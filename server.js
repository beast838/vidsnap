const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { getProxy, runYtDlp, getProxyStatus } = require('./proxy');
const { scrapeInstagramPost } = require('./instagram-scraper');
const GALLERY_DL_PATH = process.env.GALLERY_DL_PATH || 'gallery-dl';

// Helper function to run gallery-dl
// Always resolves with output (even on error) so we can parse partial results
async function runGalleryDl(url, extraArgs = [], label = "") {
    const logPrefix = label ? `[gallery-dl:${label}]` : "[gallery-dl]";
    
    return new Promise((resolve, reject) => {
        // Always add URL at the end, don't include it in extraArgs
        const args = [...extraArgs, url];
        console.log(`${logPrefix} Running: ${GALLERY_DL_PATH} ${args.join(' ')}`);
        
        const proc = spawn(GALLERY_DL_PATH, args);
        let output = '';
        let error = '';

        proc.stdout.on('data', (d) => { output += d.toString(); });
        proc.stderr.on('data', (d) => { error += d.toString(); });

        proc.on('close', (code) => {
            // Always resolve with output - let caller decide if it's valid
            // gallery-dl may output partial data even when exiting with error
            resolve({ output, error, code });
        });

        proc.on('error', (err) => {
            reject(err.message);
        });
    });
}

const app = express();
const PORT = process.env.PORT || 3001;
const TEMP_DIR = process.env.TEMP_DIR || path.join(__dirname, 'temp');

// Binary paths - use environment variables for cross-platform support
// In Docker/Linux: defaults to 'yt-dlp' and 'ffmpeg' in PATH
// On Windows/development: set via .env file
const YT_DLP_PATH = process.env.YT_DLP_PATH || 'yt-dlp';
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';

// Ensure temp directory exists for cleanup
if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
}

// Health check endpoint (for Render load balancer)
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Root health check
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Middleware
// CORS is enabled globally to allow cross-origin requests from the frontend
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiting
const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: { error: 'Too many requests, please try again later.' }
});
app.use('/api/', limiter);

// ─── Instagram Post Info — extract images from Instagram posts ───────────────
// Uses cached scraper (fast HTTP + Puppeteer fallback) with persistent browser
app.post('/api/instagram-info', async (req, res) => {
    const { url } = req.body;

    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    // For Instagram posts, use the fast cached scraper directly (skip gallery-dl/yt-dlp)
    if (url.includes('instagram.com/p/') || url.includes('instagram.com/reel/') || url.includes('instagram.com/tv/')) {
        try {
            const postData = await scrapeInstagramPost(url);
            
            const images = (postData.images || []).map((img, index) => ({
                id: img.id || `${index}`,
                url: img.url,
                thumbnail: img.thumbnail || img.url,
                width: img.width || 0,
                height: img.height || 0,
                title: img.title || `Image ${index + 1}`,
                filesize: 0,
                ext: 'jpg'
            }));

            if (images.length === 0) {
                throw new Error('No images found in this Instagram post');
            }

            // Use description/caption as title if available, otherwise fall back to title
            const displayTitle = postData.description || postData.title || 'Instagram Post';
            
            return res.json({
                type: 'instagram',
                title: displayTitle,
                thumbnail: images[images.length - 1].thumbnail || images[0].thumbnail,
                uploader: postData.uploader || 'Instagram',
                uploaderUrl: postData.uploaderUrl || '',
                description: postData.description || '',
                viewCount: 0, // Instagram posts don't have view counts
                likeCount: 0,
                duration: 0,
                images: images,
                imageCount: images.length
            });
        } catch (error) {
            console.error('Error fetching Instagram info:', error.message);
            // Fall through to old methods if scraper fails
        }
    }

    // Try gallery-dl for Instagram posts (better image support)
    let galleryDlResult = null;
    let galleryDlError = null;
    
    try {
        // gallery-dl outputs one JSON object per image, use -j for JSON lines format
        const galleryArgs = ['-j', '--no-download'];
        const result = await runGalleryDl(url, galleryArgs, 'instagram-info');
        
        // runGalleryDl always resolves - check if we got valid output
        if (result.output && result.output.trim()) {
            galleryDlResult = result.output;
        } else {
            galleryDlError = result.error || 'No output from gallery-dl';
            console.log('[instagram-info] gallery-dl failed:', galleryDlError);
        }
    } catch (error) {
        galleryDlError = error;
        const errorMsg = error?.message || error?.toString() || 'Unknown error';
        console.log('[instagram-info] gallery-dl failed:', errorMsg);
    }
    
    // If gallery-dl succeeded, parse the result
    if (galleryDlResult) {
        try {
            // gallery-dl outputs a JSON array: [[num, {data}], [num, {data}], ...]
            // or JSON lines format depending on the version
            let items = [];
            
            // Try parsing as JSON array first
            try {
                const parsed = JSON.parse(galleryDlResult.trim());
                if (Array.isArray(parsed)) {
                    // Handle [[num, {data}], ...] format
                    if (parsed.length > 0 && Array.isArray(parsed[0])) {
                        // Filter out error items
                        items = parsed
                            .filter(item => Array.isArray(item) && item.length >= 2)
                            .map(item => item[1])
                            .filter(item => !item.error); // Skip error entries
                    } else {
                        // Handle [{data}, {data}, ...] format
                        items = parsed.filter(item => typeof item === 'object' && item !== null && !item.error);
                    }
                }
            } catch (arrayError) {
                // Fallback: try JSON lines format
                const lines = galleryDlResult.trim().split('\n').filter(line => line.trim());
                for (const line of lines) {
                    try {
                        const item = JSON.parse(line);
                        if (Array.isArray(item) && item.length >= 2) {
                            const data = item[1];
                            if (!data.error) items.push(data);
                        } else if (typeof item === 'object' && item !== null && !item.error) {
                            items.push(item);
                        }
                    } catch (e) {
                        // Skip invalid lines
                    }
                }
            }
            
            if (items.length > 0) {
                const firstItem = items[0];
                const images = [];
                
                // Parse all images from the items
                for (const item of items) {
                    if (item.url) {
                        images.push({
                            id: String(item.num || images.length + 1),
                            url: item.url,
                            thumbnail: item.url,
                            width: item.width || 0,
                            height: item.height || 0,
                            title: item.title || firstItem.title || ''
                        });
                    }
                }
                
                if (images.length > 0) {
                    return res.json({
                        type: 'instagram',
                        title: firstItem.title || firstItem.description || 'Instagram Post',
                        thumbnail: images[0].thumbnail,
                        uploader: firstItem.uploader || 'Instagram',
                        uploaderUrl: firstItem.uploader_url || '',
                        description: firstItem.description || '',
                        viewCount: 0,
                        likeCount: 0,
                        duration: 0,
                        images: images,
                        imageCount: images.length
                    });
                }
            }
        } catch (parseError) {
            console.log('[instagram-info] Failed to parse gallery-dl result:', parseError.message);
            console.log('[instagram-info] Raw output:', galleryDlResult.substring(0, 500));
        }
    }
    
    // Fallback: Try yt-dlp
    let ytDlpResult = null;
    let ytDlpError = null;
    
    try {
        const instaArgs = ['-J', '--no-download', '--no-warnings', '--extractor-retries', '3', '--force-ipv4', '--allow-unplayable-formats', '--no-check-formats'];
        ytDlpResult = await runYtDlp(url, instaArgs, 'instagram-info', YT_DLP_PATH);
    } catch (error) {
        ytDlpError = error;
        const errorMsg = error?.message || error?.toString() || 'Unknown error';
        console.log('[instagram-info] yt-dlp without cookies failed:', errorMsg);
        
        // Try with cookies as fallback
        try {
            const instaArgsWithCookies = ['-J', '--no-download', '--no-warnings', '--extractor-retries', '3', '--force-ipv4', '--allow-unplayable-formats', '--no-check-formats', '--cookies-from-browser', 'chrome'];
            ytDlpResult = await runYtDlp(url, instaArgsWithCookies, 'instagram-info', YT_DLP_PATH);
            ytDlpError = null; // Success with cookies
        } catch (error2) {
            const errorMsg2 = error2?.message || error2?.toString() || 'Unknown error';
            console.log('[instagram-info] yt-dlp with cookies also failed:', errorMsg2);
        }
    }

    // If yt-dlp succeeded, parse the result
    if (ytDlpResult) {
        try {
            const data = JSON.parse(ytDlpResult);
            const images = [];

            if (data._type === 'image' || data.ext === 'unknown') {
                images.push({
                    id: data.id || '1',
                    url: data.url || data.webpage_url,
                    thumbnail: data.thumbnail || data.url || data.webpage_url,
                    width: data.width || 0,
                    height: data.height || 0,
                    title: data.title || ''
                });
            } else if (data._type === 'playlist' && data.entries) {
                for (const entry of data.entries) {
                    if (entry._type === 'image' || entry.ext === 'unknown') {
                        images.push({
                            id: entry.id || `${images.length + 1}`,
                            url: entry.url || entry.webpage_url,
                            thumbnail: entry.thumbnail || entry.url || entry.webpage_url,
                            width: entry.width || 0,
                            height: entry.height || 0,
                            title: entry.title || ''
                        });
                    }
                }
                if (images.length === 0 && (data._type === 'image' || data.ext === 'unknown')) {
                    images.push({
                        id: data.id || '1',
                        url: data.url || data.webpage_url,
                        thumbnail: data.thumbnail || data.url || data.webpage_url,
                        width: data.width || 0,
                        height: data.height || 0,
                        title: data.title || ''
                    });
                }
            } else if (data._type === 'video') {
                images.push({
                    id: data.id || '1',
                    url: data.thumbnail || data.url,
                    thumbnail: data.thumbnail || data.url,
                    width: data.width || 0,
                    height: data.height || 0,
                    title: data.title || ''
                });
            }

            if (images.length > 0) {
                return res.json({
                    type: 'instagram',
                    title: data.title || data.description || 'Instagram Post',
                    thumbnail: images[images.length - 1].thumbnail || images[0].thumbnail,
                    uploader: data.uploader || data.uploader_id || 'Instagram',
                    uploaderUrl: data.uploader_url || '',
                    description: data.description || '',
                    viewCount: data.view_count || 0,
                    likeCount: data.like_count || 0,
                    duration: data.duration || 0,
                    images: images,
                    imageCount: images.length
                });
            }
        } catch (parseError) {
            console.log('[instagram-info] Failed to parse yt-dlp result:', parseError.message);
        }
    }

    // Fallback: Use HTTP scraper
    try {
        const postData = await scrapeInstagramPost(url);

        const images = (postData.images || []).map((img, index) => ({
            id: img.id || `${index}`,
            url: img.url,
            thumbnail: img.thumbnail || img.url,
            width: img.width || 0,
            height: img.height || 0,
            title: img.title || `Image ${index + 1}`,
            filesize: 0,
            ext: 'jpg'
        }));

        if (images.length === 0) {
            throw new Error('No images found in this Instagram post');
        }

        res.json({
            type: 'instagram',
            title: postData.title || 'Instagram Post',
            thumbnail: images[images.length - 1].thumbnail || images[0].thumbnail,
            uploader: postData.uploader || 'Instagram',
            uploaderUrl: postData.uploaderUrl || '',
            description: postData.description || '',
            viewCount: 0,
            likeCount: 0,
            duration: 0,
            images: images,
            imageCount: images.length
        });

    } catch (error) {
        console.error('Error fetching Instagram info:', error.message);
        let errorMsg = 'Failed to fetch Instagram post. ';
        const errStr = error.message || '';
        if (errStr.includes('404') || errStr.includes('not found')) {
            errorMsg += 'This post does not exist or has been removed.';
        } else if (errStr.includes('private') || errStr.includes('login')) {
            errorMsg += 'This post is private. Make sure the Instagram account is public.';
        } else {
            errorMsg += errStr;
        }
        res.status(500).json({
            error: errorMsg,
            details: error.message
        });
    }
});

// ─── Thumbnail proxy — serves images with proper headers for Instagram CDN ──
app.get('/api/thumbnail', async (req, res) => {
    const { url } = req.query;
    
    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    try {
        const https = require('https');
        const http = require('http');
        
        const parsedUrl = new URL(url);
        const protocol = parsedUrl.protocol === 'https:' ? https : http;
        
        const options = {
            hostname: parsedUrl.hostname,
            path: parsedUrl.pathname + parsedUrl.search,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9',
                'Referer': 'https://www.instagram.com/',
                'Origin': 'https://www.instagram.com'
            }
        };

        protocol.get(options, (imgRes) => {
            if (imgRes.statusCode >= 300 && imgRes.statusCode < 400 && imgRes.headers.location) {
                const redirectUrl = imgRes.headers.location.startsWith('http')
                    ? imgRes.headers.location
                    : new URL(imgRes.headers.location, url).href;
                res.redirect(redirectUrl);
                return;
            }

            if (imgRes.statusCode !== 200) {
                return res.status(502).json({ error: `Image server returned status ${imgRes.statusCode}` });
            }

            const contentType = imgRes.headers['content-type'] || 'image/jpeg';
            res.setHeader('Content-Type', contentType);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            imgRes.pipe(res);
        }).on('error', (err) => {
            res.status(502).json({ error: 'Failed to fetch thumbnail', details: err.message });
        });

    } catch (error) {
        res.status(500).json({ error: 'Failed to fetch thumbnail', details: error.message });
    }
});

// ─── Instagram Image Download — proxy download a single image ───────────────
app.post('/api/instagram-download', async (req, res) => {
    const { imageUrl, filename } = req.body;

    if (!imageUrl) {
        return res.status(400).json({ error: 'Image URL is required' });
    }

    try {
        const https = require('https');
        const http = require('http');

        const safeFilename = (filename || 'instagram-image.jpg').replace(/[<>:"/\\|?*]/g, '_');
        const ext = (safeFilename.split('.').pop() || 'jpg').toLowerCase();

        const contentTypeMap = {
            'jpg': 'image/jpeg',
            'jpeg': 'image/jpeg',
            'png': 'image/png',
            'webp': 'image/webp',
            'gif': 'image/gif'
        };
        const contentType = contentTypeMap[ext] || 'application/octet-stream';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeFilename)}`);
        res.setHeader('X-Filename', encodeURIComponent(safeFilename));

        // Download and stream the image with retry logic
        const maxRedirects = 5;
        let redirectCount = 0;

        function doDownload(urlToFetch) {
            const proto = urlToFetch.startsWith('https') ? https : http;
            const options = {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Referer': 'https://www.instagram.com/'
                }
            };

            proto.get(urlToFetch, options, (imgRes) => {
                // Handle redirects
                if (imgRes.statusCode >= 300 && imgRes.statusCode < 400 && imgRes.headers.location) {
                    if (redirectCount++ >= maxRedirects) {
                        return respondError(502, 'Too many redirects');
                    }
                    const redirectUrl = imgRes.headers.location.startsWith('http')
                        ? imgRes.headers.location
                        : new URL(imgRes.headers.location, urlToFetch).href;
                    doDownload(redirectUrl);
                    return;
                }

                if (imgRes.statusCode !== 200) {
                    return respondError(502, `Image server returned status ${imgRes.statusCode}`);
                }

                const totalSize = parseInt(imgRes.headers['content-length'] || '0', 10);
                if (totalSize > 0) res.setHeader('Content-Length', totalSize);
                imgRes.pipe(res);
            }).on('error', (err) => {
                if (!res.headersSent) respondError(502, err.message);
            });
        }

        function respondError(status, msg) {
            if (!res.headersSent) {
                res.status(status).json({ error: 'Failed to download image', details: msg });
            }
        }

        doDownload(imageUrl);

    } catch (error) {
        console.error('Instagram download error:', error.message);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Download failed', details: error.message });
        }
    }
});

// ─── Get available formats for a URL ──────────────────────────────────────────
// Uses runYtDlp which handles smart proxy rotation, retries, and fallback to direct.
app.post('/api/formats', async (req, res) => {
    const { url } = req.body;

    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    try {
        // runYtDlp handles proxy selection, retries across proxies, and fallback to direct
        const result = await runYtDlp(url, ['-J', '--no-download'], 'formats', YT_DLP_PATH);

        const data = JSON.parse(result);

        // Extract format information
        const formats = (data.formats || []).map(f => ({
            formatId: f.format_id,
            ext: f.ext,
            quality: f.height ? `${f.height}p` : (f.abr ? `${Math.round(f.abr)}kbps` : 'audio'),
            filesize: f.filesize || f.filesize_approx || 0,
            formatNote: f.format_note || '',
            resolution: f.height ? `${f.width}x${f.height}` : 'Audio',
            vcodec: f.vcodec || 'none',
            acodec: f.acodec || 'none',
            fps: f.fps || 0,
            tbr: f.tbr ? Math.round(f.tbr) : 0
        }));

        // Group formats
        const grouped = {
            videoOnly: formats.filter(f => f.vcodec !== 'none' && f.acodec === 'none'),
            videoWithAudio: formats.filter(f => f.vcodec !== 'none' && f.acodec !== 'none'),
            audioOnly: formats.filter(f => f.vcodec === 'none' && f.acodec !== 'none'),
            bestQuality: formats
                .filter(f => f.vcodec !== 'none')
                .sort((a, b) => {
                    const aScore = a.filesize > 0 ? a.filesize : (a.tbr || 0);
                    const bScore = b.filesize > 0 ? b.filesize : (b.tbr || 0);
                    return bScore - aScore;
                })
                .slice(0, 5)
        };

        // Use description/caption as title if available (especially for Instagram)
        const displayTitle = data.description || data.title || 'Unknown';
        
        res.json({
            title: displayTitle,
            thumbnail: data.thumbnail || '',
            duration: data.duration || 0,
            uploader: data.uploader || 'Unknown',
            viewCount: data.view_count || 0,
            likeCount: data.like_count || 0,
            commentCount: data.comment_count || 0,
            formats: grouped,
            allFormats: formats
        });
    } catch (error) {
        console.error('Error fetching formats:', error.message);
        res.status(500).json({
            error: 'Failed to fetch video information',
            details: error.message
        });
    }
});

// ─── Proxy health status endpoint ─────────────────────────────────────────────
app.get('/api/proxy-status', (req, res) => {
    const status = getProxyStatus();
    res.json({
        enabled: require('./config.js').PROXY_CONFIG.enabled,
        proxies: status,
    });
});

// ─── Download video (GET) — for mobile/native browser downloads ──────────────
// Accepts query parameters so mobile browsers can trigger native download
// without blob/HTTPS security restrictions.
app.get('/api/download', async (req, res) => {
    let { url, formatId, type, ext, hasAudio } = req.query;
    
    // The URL parameter may be double-encoded from the query string.
    // Try to decode it properly to handle URLs with special chars like &, ?, =
    if (url) {
        url = decodeURIComponent(url);
        // Handle cases where decodeURIComponent was already applied (double-encoding)
        if (url.includes('%')) {
            try { url = decodeURIComponent(url); } catch(e) {}
        }
    }

    if (!url || !formatId) {
        return res.status(400).json({ error: 'URL and format ID are required' });
    }

    try {
        // Get video info for filename (with smart proxy + fallback)
        const infoResult = await runYtDlp(url, ['--print', 'filename', '-o', '%(title)s.%(ext)s'], 'download-info', YT_DLP_PATH);

        let filename = infoResult.trim().replace(/[<>:"/\\|?*]/g, '');

        // Build yt-dlp format argument
        let formatArg;
        let finalExtension;
        let useRecode = false;
        const audioExt = ext || 'm4a';

        if (type === 'audio') {
            if (formatId === 'bestaudio[ext=mp3]') {
                formatArg = 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best';
                finalExtension = 'mp3';
                useRecode = true;
            } else {
                formatArg = `${formatId}/bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best`;
                finalExtension = audioExt;
            }
        } else if (type === 'video' || type === 'best') {
            formatArg = `${formatId}+bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best`;
            finalExtension = ext || 'mp4';
        } else {
            formatArg = formatId;
            finalExtension = ext || 'mp4';
        }

        filename = filename.replace(/\.[^.]+$/, '') + '.' + finalExtension;

        const tempId = crypto.randomBytes(8).toString('hex');
        const tempFilepath = path.join(TEMP_DIR, `${tempId}_${filename}`);

        const safeFilename = filename.replace(/[<>:"/\\|?*]/g, '_');
        let contentType;
        if (finalExtension === 'mp3') contentType = 'audio/mpeg';
        else if (finalExtension === 'mp4') contentType = 'video/mp4';
        else if (finalExtension === 'm4a') contentType = 'audio/mp4';
        else if (finalExtension === 'webm') contentType = 'video/webm';
        else if (finalExtension === '3gp') contentType = 'video/3gpp';
        else contentType = 'application/octet-stream';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeFilename)}`);
        res.setHeader('X-Filename', encodeURIComponent(safeFilename));

        const baseYtArgs = [
            '-f', formatArg,
            '-o', tempFilepath,
            '--no-playlist',
            '--progress',
            '--newline',
            '--ffmpeg-location', FFMPEG_PATH,
        ];

        if (useRecode) {
            baseYtArgs.push('--recode-video', finalExtension);
        } else if (type === 'video' || type === 'best') {
            baseYtArgs.push('--merge-output-format', 'mp4');
        }

        baseYtArgs.push(url);

        function cleanupTempFiles() {
            try {
                const tempFiles = fs.readdirSync(TEMP_DIR).filter(f => f.startsWith(tempId));
                tempFiles.forEach(f => fs.unlink(path.join(TEMP_DIR, f), () => {}));
            } catch (_) {}
        }

        function streamFileToClient() {
            let actualFilepath = tempFilepath;
            let actualFilename = filename;
            try {
                const tempFiles = fs.readdirSync(TEMP_DIR)
                    .filter(f => f.startsWith(tempId))
                    .sort((a, b) => b.length - a.length);
                if (tempFiles.length > 0) {
                    actualFilepath = path.join(TEMP_DIR, tempFiles[0]);
                    actualFilename = tempFiles[0].replace(`${tempId}_`, '');
                }
                const stats = fs.statSync(actualFilepath);
                const finalSafeFilename = actualFilename.replace(/[<>:"/\\|?*]/g, '_');
                res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(finalSafeFilename)}`);
                res.setHeader('X-Filename', encodeURIComponent(finalSafeFilename));
                const readStream = fs.createReadStream(actualFilepath);
                readStream.on('open', () => {
                    res.setHeader('Content-Length', stats.size);
                    res.setHeader('X-Filesize', stats.size);
                });
                readStream.on('error', (err) => {
                    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream file', details: err.message });
                });
                res.on('finish', () => fs.unlink(actualFilepath, (err) => {
                    if (err) console.error('Failed to delete temp file:', err.message);
                }));
                readStream.pipe(res);
            } catch (err) {
                if (!res.headersSent) res.status(500).json({ error: 'Download failed — no output file produced', details: err.message });
                cleanupTempFiles();
            }
        }

        function spawnDownload(proxyUrl) {
            const args = [...baseYtArgs];
            if (proxyUrl) {
                args.splice(args.indexOf(url), 0, '--proxy', proxyUrl);
            }
            const proc = spawn(YT_DLP_PATH, args);
            let errorData = '';
            proc.stderr.on('data', (data) => { errorData += data.toString(); });
            return { proc, getError: () => errorData };
        }

        const dlProxy = await getProxy();

        if (dlProxy) {
            const { proc, getError } = spawnDownload(dlProxy);
            proc.on('error', (err) => {
                if (!res.headersSent) res.status(500).json({ error: 'Failed to start download process', details: err.message });
            });
            proc.on('close', (code) => {
                if (code === 0) { streamFileToClient(); }
                else {
                    const retry = spawnDownload(null);
                    retry.proc.on('error', (err) => {
                        cleanupTempFiles();
                        if (!res.headersSent) res.status(500).json({ error: 'Failed to start download process', details: err.message });
                    });
                    retry.proc.on('close', (retryCode) => {
                        if (retryCode === 0) { streamFileToClient(); }
                        else {
                            cleanupTempFiles();
                            if (!res.headersSent) res.status(500).json({ error: 'Download failed', details: retry.getError() || getError() || 'Unknown error' });
                        }
                    });
                }
            });
        } else {
            const { proc, getError } = spawnDownload(null);
            proc.on('error', (err) => {
                if (!res.headersSent) res.status(500).json({ error: 'Failed to start download process', details: err.message });
            });
            proc.on('close', (code) => {
                if (code === 0) { streamFileToClient(); }
                else {
                    cleanupTempFiles();
                    if (!res.headersSent) res.status(500).json({ error: 'Download failed', details: getError() || 'Unknown error' });
                }
            });
        }
    } catch (error) {
        console.error('Download error:', error.message);
        if (!res.headersSent) res.status(500).json({ error: 'Download failed', details: error.message });
    }
});

// ─── Download video (POST) — for desktop streaming with progress ─────────────
app.post('/api/download', async (req, res) => {
    const { url, formatId, type, ext, hasAudio } = req.body;

    if (!url || !formatId) {
        return res.status(400).json({ error: 'URL and format ID are required' });
    }

    try {
        // Get video info for filename (with smart proxy + fallback)
        const infoResult = await runYtDlp(url, ['--print', 'filename', '-o', '%(title)s.%(ext)s'], 'download-info', YT_DLP_PATH);

        let filename = infoResult.trim().replace(/[<>:"/\\|?*]/g, '');

        // Build yt-dlp format argument
        let formatArg;
        let finalExtension;
        let useRecode = false;
        const audioExt = ext || 'm4a';

        if (type === 'audio') {
            if (formatId === 'bestaudio[ext=mp3]') {
                // bestaudio[ext=mp3] never matches — yt-dlp downloads raw audio, not pre-encoded MP3s
                // Download best audio and recode to MP3 via ffmpeg
                // Broaden fallback chain: m4a → webm → any audio (many videos lack m4a)
                formatArg = 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best';
                finalExtension = 'mp3';
                useRecode = true;
            } else {
                // Broaden fallback chain for better mobile compatibility
                formatArg = `${formatId}/bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best`;
                finalExtension = audioExt;
            }
        } else if (type === 'video' || type === 'best') {
            // For video: download the selected video format + best audio, and merge them
            // Broaden audio fallback: m4a → webm → any audio (many videos lack m4a)
            formatArg = `${formatId}+bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best`;
            finalExtension = ext || 'mp4';
        } else {
            formatArg = formatId;
            finalExtension = ext || 'mp4';
        }

        // Force the filename extension to match the target output format
        filename = filename.replace(/\.[^.]+$/, '') + '.' + finalExtension;

        // Use a temp file path (unique per request)
        const tempId = crypto.randomBytes(8).toString('hex');
        const tempFilepath = path.join(TEMP_DIR, `${tempId}_${filename}`);

        // Set response headers for file download
        const safeFilename = filename.replace(/[<>:"/\\|?*]/g, '_');
        let contentType;
        if (finalExtension === 'mp3') {
            contentType = 'audio/mpeg';
        } else if (finalExtension === 'mp4') {
            contentType = 'video/mp4';
        } else if (finalExtension === 'm4a') {
            contentType = 'audio/mp4';
        } else if (finalExtension === 'webm') {
            contentType = 'video/webm';
        } else if (finalExtension === '3gp') {
            contentType = 'video/3gpp';
        } else {
            contentType = 'application/octet-stream';
        }
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeFilename)}`);
        res.setHeader('X-Filename', encodeURIComponent(safeFilename));

        // Build base yt-dlp arguments (proxy will be added per-attempt)
        const baseYtArgs = [
            '-f', formatArg,
            '-o', tempFilepath,
            '--no-playlist',
            '--progress',
            '--newline',
            '--ffmpeg-location', FFMPEG_PATH,
        ];

        // Add merge/output args - use --merge-output-format for proper audio+video merging
        if (useRecode) {
            baseYtArgs.push('--recode-video', finalExtension);
        } else if (type === 'video' || type === 'best') {
            // --merge-output-format tells yt-dlp to merge the separately downloaded audio and video streams
            baseYtArgs.push('--merge-output-format', 'mp4');
        }

        baseYtArgs.push(url);

        // ── Helper: clean up temp files for this request ──
        function cleanupTempFiles() {
            try {
                const tempFiles = fs.readdirSync(TEMP_DIR).filter(f => f.startsWith(tempId));
                tempFiles.forEach(f => {
                    fs.unlink(path.join(TEMP_DIR, f), () => {});
                });
            } catch (_) {}
        }

        // ── Helper: stream downloaded file to client ──
        function streamFileToClient() {
            let actualFilepath = tempFilepath;
            let actualFilename = filename;

            try {
                const tempFiles = fs.readdirSync(TEMP_DIR)
                    .filter(f => f.startsWith(tempId))
                    .sort((a, b) => b.length - a.length);

                if (tempFiles.length > 0) {
                    actualFilepath = path.join(TEMP_DIR, tempFiles[0]);
                    actualFilename = tempFiles[0].replace(`${tempId}_`, '');
                }

                const stats = fs.statSync(actualFilepath);
                console.log(`[download] Serving file: ${actualFilepath} (${stats.size} bytes)`);
                const readStream = fs.createReadStream(actualFilepath);

                // Set Content-Disposition now that we know the real filename/extension
                const finalSafeFilename = actualFilename.replace(/[<>:"/\\|?*]/g, '_');
                res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(finalSafeFilename)}`);
                res.setHeader('X-Filename', encodeURIComponent(finalSafeFilename));

                readStream.on('open', () => {
                    res.setHeader('Content-Length', stats.size);
                    res.setHeader('X-Filesize', stats.size);
                });

                readStream.on('error', (err) => {
                    console.error('Stream error:', err.message);
                    if (!res.headersSent) {
                        res.status(500).json({ error: 'Failed to stream file', details: err.message });
                    }
                });

                // Clean up temp file AFTER the response is fully sent
                res.on('finish', () => {
                    fs.unlink(actualFilepath, (err) => {
                        if (err) console.error('Failed to delete temp file:', err.message);
                    });
                });

                readStream.pipe(res);
            } catch (err) {
                console.error('File access error:', err.message);
                if (!res.headersSent) {
                    res.status(500).json({ error: 'Download failed — no output file produced', details: err.message });
                }
                cleanupTempFiles();
            }
        }

        // ── Helper: spawn yt-dlp download process ──
        function spawnDownload(proxyUrl) {
            const args = [...baseYtArgs];
            if (proxyUrl) {
                args.splice(args.indexOf(url), 0, '--proxy', proxyUrl);
            }
            const proc = spawn(YT_DLP_PATH, args);
            let errorData = '';
            proc.stderr.on('data', (data) => { errorData += data.toString(); });
            return { proc, getError: () => errorData };
        }

        // ── Download strategy: proxy first, then direct fallback ──
        const dlProxy = await getProxy();

        if (dlProxy) {
            console.log(`[proxy:download] Attempting download with proxy: ${dlProxy.replace(/\/\/[^@]+@/, '//***:***@')}`);

            const { proc, getError } = spawnDownload(dlProxy);

            proc.on('error', (err) => {
                if (!res.headersSent) {
                    res.status(500).json({ error: 'Failed to start download process', details: err.message });
                }
            });

            proc.on('close', (code) => {
                if (code === 0) {
                    streamFileToClient();
                } else {
                    // Proxy failed — retry WITHOUT proxy (direct connection)
                    console.log('[proxy:download] Download failed with proxy, retrying WITHOUT proxy...');

                    const retry = spawnDownload(null);

                    retry.proc.on('error', (err) => {
                        cleanupTempFiles();
                        if (!res.headersSent) {
                            res.status(500).json({ error: 'Failed to start download process', details: err.message });
                        }
                    });

                    retry.proc.on('close', (retryCode) => {
                        if (retryCode === 0) {
                            streamFileToClient();
                        } else {
                            cleanupTempFiles();
                            if (!res.headersSent) {
                                res.status(500).json({
                                    error: 'Download failed with and without proxy',
                                    details: retry.getError() || getError() || 'Unknown error'
                                });
                            }
                        }
                    });
                }
            });
        } else {
            // No proxy configured — run direct
            console.log('[download] No proxy, running download directly');
            const { proc, getError } = spawnDownload(null);

            proc.on('error', (err) => {
                if (!res.headersSent) {
                    res.status(500).json({ error: 'Failed to start download process', details: err.message });
                }
            });

            proc.on('close', (code) => {
                if (code === 0) {
                    streamFileToClient();
                } else {
                    cleanupTempFiles();
                    if (!res.headersSent) {
                        res.status(500).json({
                            error: 'Download failed',
                            details: getError() || 'Unknown error'
                        });
                    }
                }
            });
        }

    } catch (error) {
        console.error('Download error:', error.message);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Download failed', details: error.message });
        }
    }
});

// Clean up old temp files periodically (every 10 minutes)
setInterval(() => {
    try {
        const files = fs.readdirSync(TEMP_DIR);
        const now = Date.now();
        files.forEach(file => {
            const filepath = path.join(TEMP_DIR, file);
            const stats = fs.statSync(filepath);
            // Delete temp files older than 5 minutes
            if (now - stats.mtimeMs > 5 * 60 * 1000) {
                fs.unlinkSync(filepath);
                console.log(`Cleaned up old temp file: ${file}`);
            }
        });
    } catch (err) {
        console.error('Cleanup error:', err.message);
    }
}, 10 * 60 * 1000);

app.listen(PORT, () => {
    console.log(`🎥 Video Downloader server running at http://localhost:${PORT}`);
    console.log(`📁 Temp directory: ${TEMP_DIR}`);
});