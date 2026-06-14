const express = require('express');
const cors = require('cors');
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 3001;
const TEMP_DIR = process.env.TEMP_DIR || path.join(__dirname, 'temp');

// Binary paths - use environment variables for cross-platform support
const YT_DLP_PATH = process.env.YT_DLP_PATH || 'C:\\Users\\BEAST\\AppData\\Roaming\\Python\\Python314\\Scripts\\yt-dlp.exe';
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'C:\\Users\\BEAST\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-8.1.1-full_build\\bin\\ffmpeg.exe';

// Ensure temp directory exists for cleanup (still needed for yt-dlp to write output)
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
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiting
const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: { error: 'Too many requests, please try again later.' }
});
app.use('/api/', limiter);

// Get available formats for a URL
app.post('/api/formats', async (req, res) => {
    const { url } = req.body;
    
    if (!url) {
        return res.status(400).json({ error: 'URL is required' });
    }

    try {
        // Get video info with formats
        const result = execSync(
            `"${YT_DLP_PATH}" -J --no-download "${url}"`,
            { timeout: 30000, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }
        );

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

        // Group formats - fixed filtering logic
        const grouped = {
            videoOnly: formats.filter(f => f.vcodec !== 'none' && f.acodec === 'none'),
            videoWithAudio: formats.filter(f => f.vcodec !== 'none' && f.acodec !== 'none'),
            audioOnly: formats.filter(f => f.vcodec === 'none' && f.acodec !== 'none'),
            bestQuality: formats.filter(f => f.filesize > 0).sort((a, b) => b.filesize - a.filesize).slice(0, 3)
        };

        res.json({
            title: data.title || 'Unknown',
            thumbnail: data.thumbnail || '',
            duration: data.duration || 0,
            uploader: data.uploader || 'Unknown',
            viewCount: data.view_count || 0,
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

// Download video - stream directly to client, no server-side file storage
app.post('/api/download', async (req, res) => {
    const { url, formatId, type, ext, hasAudio } = req.body;

    if (!url || !formatId) {
        return res.status(400).json({ error: 'URL and format ID are required' });
    }

    try {
        // Get video info for filename
        const infoResult = execSync(
            `"${YT_DLP_PATH}" --print filename -o "%(title)s.%(ext)s" "${url}"`,
            { timeout: 15000, encoding: 'utf-8' }
        );
        
        let filename = infoResult.trim().replace(/[<>:"/\\|?*]/g, '');
        
        // Build yt-dlp format argument
        let formatArg;
        let finalExtension;
        let useRecode = false; // Only recode when necessary (e.g., MP3 conversion)
        const audioExt = ext || 'm4a'; // Extension from the client's format data

        if (type === 'audio') {
            // Custom MP3 option - download best audio and convert to mp3 via ffmpeg recode
            if (formatId === 'bestaudio[ext=mp3]') {
                formatArg = 'bestaudio/best';
                finalExtension = 'mp3';
                useRecode = true;
            } else {
                // Specific YouTube audio format (e.g., "140" for m4a 128kbps)
                // Use the exact format ID to download what the user selected
                formatArg = formatId;
                finalExtension = audioExt;
            }
        } else if (type === 'video') {
            // Use the format the user selected - no fallback chain that silently changes format
            if (hasAudio) {
                // Format already has audio (e.g., format 22 = 720p with audio)
                formatArg = formatId;
                finalExtension = ext || 'mp4';
            } else {
                // Video-only format - merge with best audio
                formatArg = `${formatId}+bestaudio[ext=m4a]`;
                finalExtension = ext || 'mp4';
            }
        } else {
            // 'best' tab or default - use the exact format ID selected by the user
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

        // Build yt-dlp arguments
        const ytArgs = [
            '-f', formatArg,
            '-o', tempFilepath,
            '--no-playlist',
            '--progress',
            '--newline',
            '--ffmpeg-location', FFMPEG_PATH,
        ];
        
        // Only use --recode-video when we need to convert the format
        // MP3: recode to convert m4a/opus → mp3
        // Video: recode to ensure MP4 container with H.264+AAC (only for mp4 target)
        if (useRecode) {
            ytArgs.push('--recode-video', finalExtension);
        } else if (type === 'video' && !hasAudio) {
            // Video-only merged with audio may need remuxing - let yt-dlp decide
            // Don't force recode unless specific extension is needed
            if (finalExtension === 'mp4') {
                ytArgs.push('--recode-video', 'mp4');
            }
        } else if (type === 'video' && hasAudio) {
            // Format already has audio and proper container - no recode needed
            // unless the format is something unusual
            if (ext === 'webm' || ext === '3gp') {
                // Keep original format, no recode needed
            } else {
                // For mp4 or unknown, still no forced recode
                // yt-dlp will keep the original format's container
            }
        }
        
        ytArgs.push(url);

        // Spawn yt-dlp process - write to temp file
        const ytProcess = spawn(YT_DLP_PATH, ytArgs);

        let errorData = '';

        ytProcess.stderr.on('data', (data) => {
            errorData += data.toString();
        });

        ytProcess.on('close', (code) => {
            if (code === 0) {
                // Check if the actual file has a different extension (yt-dlp may change it)
                let actualFilepath = tempFilepath;
                const tempFiles = fs.readdirSync(TEMP_DIR)
                    .filter(f => f.startsWith(tempId))
                    .sort((a, b) => b.length - a.length); // longest = most complete name
                
                if (tempFiles.length > 0) {
                    actualFilepath = path.join(TEMP_DIR, tempFiles[0]);
                    // Update filename to actual file
                    filename = tempFiles[0].replace(`${tempId}_`, '');
                }

                // Stream the file to the client
                const readStream = fs.createReadStream(actualFilepath);
                
                readStream.on('open', () => {
                    // Send file size header for progress tracking
                    const stats = fs.statSync(actualFilepath);
                    res.setHeader('Content-Length', stats.size);
                    res.setHeader('X-Filesize', stats.size);
                });

                readStream.on('error', (err) => {
                    console.error('Stream error:', err.message);
                    if (!res.headersSent) {
                        res.status(500).json({ error: 'Failed to stream file' });
                    }
                });

                readStream.on('end', () => {
                    // Clean up temp file after streaming
                    fs.unlink(actualFilepath, (err) => {
                        if (err) console.error('Failed to delete temp file:', err.message);
                    });
                });

                readStream.pipe(res);
            } else {
                // Clean up any partial temp file
                const tempFiles = fs.readdirSync(TEMP_DIR).filter(f => f.startsWith(tempId));
                tempFiles.forEach(f => {
                    fs.unlink(path.join(TEMP_DIR, f), () => {});
                });
                
                if (!res.headersSent) {
                    res.status(500).json({
                        error: 'Download failed',
                        details: errorData || 'Unknown error'
                    });
                }
            }
        });

        ytProcess.on('error', (err) => {
            if (!res.headersSent) {
                res.status(500).json({ error: 'Failed to start download process', details: err.message });
            }
        });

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