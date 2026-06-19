const axios = require('axios');
const cheerio = require('cheerio');
const puppeteer = require('puppeteer');

// In-memory cache: { url: { data, timestamp } }
const cache = new Map();
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

// Persistent browser and page pool
let browser = null;
const pagePool = [];
const MAX_PAGES = 3;
let browserReady = false;

// Initialize browser once at startup
async function initBrowser() {
    if (browserReady) return;
    
    try {
        console.log('[instagram] Launching persistent browser...');
        browser = await puppeteer.launch({
            headless: 'new',
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--window-size=1920,1080',
                '--lang=en-US',
            ]
        });

        // Pre-create pages
        for (let i = 0; i < MAX_PAGES; i++) {
            const page = await browser.newPage();
            await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
            await page.setViewport({ width: 1920, height: 1080 });
            
            // Block unnecessary resources
            await page.setRequestInterception(true);
            page.on('request', (req) => {
                const type = req.resourceType();
                if (['image', 'stylesheet', 'font', 'media'].includes(type)) {
                    req.abort();
                } else {
                    req.continue();
                }
            });
            
            pagePool.push(page);
        }

        browserReady = true;
        console.log(`[instagram] Browser ready with ${pagePool.length} pages`);
    } catch (error) {
        console.error('[instagram] Failed to launch browser:', error.message);
    }
}

// Get an available page from the pool
async function getPage() {
    if (pagePool.length > 0) {
        return pagePool.pop();
    }
    // If no pages available, create a new one
    if (browser) {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
        await page.setViewport({ width: 1920, height: 1080 });
        
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const type = req.resourceType();
            if (['image', 'stylesheet', 'font', 'media'].includes(type)) {
                req.abort();
            } else {
                req.continue();
            }
        });
        
        return page;
    }
    throw new Error('No browser available');
}

// Return page to pool
function returnPage(page) {
    if (pagePool.length < MAX_PAGES && page && !page.isClosed()) {
        pagePool.push(page);
    }
}

// Initialize browser on module load
initBrowser();

async function scrapeInstagramPost(url) {
    if (!url.includes('instagram.com/p/') && !url.includes('instagram.com/reel/') && !url.includes('instagram.com/tv/')) {
        throw new Error('Not a valid Instagram post URL');
    }

    // Normalize URL (remove query params for cache key)
    const cacheKey = url.split('?')[0];

    // Check cache
    const cached = cache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
        console.log(`[instagram] Cache hit: ${cacheKey}`);
        return cached.data;
    }

    let page = null;
    try {
        console.log(`[instagram] Fetching: ${url}`);
        
        // Try fast HTTP method first
        try {
            const response = await axios.get(url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Accept-Encoding': 'gzip, deflate, br',
                    'Cache-Control': 'no-cache',
                    'Sec-Fetch-Dest': 'document',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'none',
                    'Upgrade-Insecure-Requests': '1'
                },
                timeout: 15000,
                maxRedirects: 5
            });

            const html = response.data;
            const $ = cheerio.load(html);

            const images = [];
            let title = 'Instagram Post';
            let uploader = 'Instagram';
            let uploaderUrl = '';
            let description = '';

            // Extract from Open Graph meta tags
            const ogImage = $('meta[property="og:image"]').attr('content');
            const ogTitle = $('meta[property="og:title"]').attr('content');
            const ogDescription = $('meta[property="og:description"]').attr('content');

            if (ogImage) {
                images.push({
                    id: '1',
                    url: ogImage,
                    thumbnail: ogImage,
                    width: 1080,
                    height: 1080,
                    title: ''
                });
            }

            if (ogTitle) title = ogTitle;
            if (ogDescription) description = ogDescription;

            // Extract username from page title
            const pageTitle = $('title').text();
            const match1 = pageTitle.match(/^(.+?)\s+on\s+Instagram/);
            const match2 = pageTitle.match(/•\s*([^•]+)\s*•/);
            
            if (match1) {
                uploader = match1[1].trim();
                uploaderUrl = `https://www.instagram.com/${uploader}/`;
            } else if (match2) {
                uploader = match2[1].trim();
                uploaderUrl = `https://www.instagram.com/${uploader}/`;
            }

            // Try to extract from JSON data in the page
            const jsonMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*({.*?});/s);
            if (jsonMatch && uploader === 'Instagram') {
                try {
                    const state = JSON.parse(jsonMatch[1]);
                    const findUsername = (obj) => {
                        if (!obj || typeof obj !== 'object') return null;
                        if (obj.username && typeof obj.username === 'string') return obj.username;
                        for (const key in obj) {
                            const result = findUsername(obj[key]);
                            if (result) return result;
                        }
                        return null;
                    };
                    const foundUsername = findUsername(state);
                    if (foundUsername) {
                        uploader = foundUsername;
                        uploaderUrl = `https://www.instagram.com/${uploader}/`;
                    }
                } catch (e) {
                    // Ignore JSON parse errors
                }
            }

            if (images.length > 0) {
                const postData = {
                    title,
                    thumbnail: images[0].thumbnail,
                    uploader,
                    uploaderUrl,
                    description,
                    images,
                    imageCount: images.length
                };

                console.log(`[instagram] ✓ ${images.length} image(s) | uploader: ${uploader}`);
                
                // Store in cache
                cache.set(cacheKey, {
                    data: postData,
                    timestamp: Date.now()
                });
                
                return postData;
            }
        } catch (error) {
            console.log(`[instagram] Fast method failed: ${error.message}, using browser`);
        }

        // Fallback to persistent browser
        if (!browserReady) {
            await initBrowser();
        }

        if (!browserReady) {
            throw new Error('Browser not available');
        }

        page = await getPage();
        
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

        const postData = await page.evaluate(() => {
            const images = [];
            let title = 'Instagram Post';
            let uploader = 'Instagram';
            let uploaderUrl = '';
            let description = '';

            const ogImage = document.querySelector('meta[property="og:image"]');
            const ogTitle = document.querySelector('meta[property="og:title"]');
            const ogDescription = document.querySelector('meta[property="og:description"]');

            if (ogImage) {
                const imgUrl = ogImage.getAttribute('content');
                if (imgUrl) {
                    images.push({
                        id: '1',
                        url: imgUrl,
                        thumbnail: imgUrl,
                        width: 1080,
                        height: 1080,
                        title: ''
                    });
                }
            }

            if (ogTitle) title = ogTitle.getAttribute('content') || title;
            if (ogDescription) description = ogDescription.getAttribute('content') || '';

            const titleEl = document.querySelector('title');
            if (titleEl) {
                const titleText = titleEl.textContent || '';
                const match1 = titleText.match(/^(.+?)\s+on\s+Instagram/);
                const match2 = titleText.match(/•\s*([^•]+)\s*•/);
                
                if (match1) {
                    uploader = match1[1].trim();
                    uploaderUrl = `https://www.instagram.com/${uploader}/`;
                } else if (match2) {
                    uploader = match2[1].trim();
                    uploaderUrl = `https://www.instagram.com/${uploader}/`;
                }
            }

            return { title, thumbnail: images[0]?.thumbnail || '', uploader, uploaderUrl, description, images, imageCount: images.length };
        });

        // Return page to pool
        returnPage(page);
        page = null;

        if (postData.images && postData.images.length > 0) {
            console.log(`[instagram] ✓ ${postData.images.length} image(s) | uploader: ${postData.uploader}`);
            
            // Store in cache
            cache.set(cacheKey, {
                data: postData,
                timestamp: Date.now()
            });
            
            return postData;
        }

        throw new Error('Could not find any images in this Instagram post');

    } catch (error) {
        if (page) {
            try { returnPage(page); } catch (_) {}
        }
        console.error('[instagram] Error:', error.message);
        throw new Error(`Failed to fetch Instagram post: ${error.message}`);
    }
}

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\n[instagram] Shutting down...');
    for (const page of pagePool) {
        try { await page.close(); } catch (_) {}
    }
    if (browser) {
        try { await browser.close(); } catch (_) {}
    }
    process.exit(0);
});

// Optional: Clear cache manually if needed
function clearCache() {
    cache.clear();
}

// Optional: Get cache stats
function getCacheStats() {
    return {
        size: cache.size,
        keys: Array.from(cache.keys())
    };
}

module.exports = { scrapeInstagramPost, clearCache, getCacheStats };