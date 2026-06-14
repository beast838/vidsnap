// State
let currentData = null;
let currentTab = 'best';
let downloadController = null; // AbortController for download

// DOM Elements
const videoUrlInput = document.getElementById('videoUrl');
const fetchBtn = document.getElementById('fetchBtn');
const loading = document.getElementById('loading');
const error = document.getElementById('error');
const errorMessage = document.getElementById('errorMessage');
const results = document.getElementById('results');
const thumbnail = document.getElementById('thumbnail');
const duration = document.getElementById('duration');
const videoTitle = document.getElementById('videoTitle');
const uploader = document.getElementById('uploader');
const views = document.getElementById('views');
const formatList = document.getElementById('formatList');
const downloadModal = document.getElementById('downloadModal');
const progressPercent = document.getElementById('progressPercent');
const downloadStatus = document.getElementById('downloadStatus');
const progressBar = document.getElementById('progressBar');
const successModal = document.getElementById('successModal');
const successFileName = document.getElementById('successFileName');
const downloadLink = document.getElementById('downloadLink');

// Event Listeners
fetchBtn.addEventListener('click', fetchFormats);
videoUrlInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') fetchFormats();
});

// API Base URL - configure this for deployment
const API_BASE = window.API_BASE_URL || '';

// Fetch available formats
async function fetchFormats() {
    const url = videoUrlInput.value.trim();
    if (!url) {
        showError('Please enter a video URL');
        return;
    }

    // Disable button and show loading
    fetchBtn.disabled = true;
    fetchBtn.querySelector('.btn-text').textContent = 'Fetching...';
    loading.classList.remove('hidden');
    error.classList.add('hidden');
    results.classList.add('hidden');

    try {
        const response = await fetch(`${API_BASE}/api/formats`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || 'Failed to fetch video information');
        }

        currentData = data;
        displayResults(data);
    } catch (err) {
        showError(err.message);
    } finally {
        fetchBtn.disabled = false;
        fetchBtn.querySelector('.btn-text').textContent = 'Fetch';
        loading.classList.add('hidden');
    }
}

// Display results
function displayResults(data) {
    // Set video info
    thumbnail.src = data.thumbnail;
    thumbnail.onerror = () => {
        thumbnail.src = 'data:image/svg+xml,' + encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="112" viewBox="0 0 200 112"><rect fill="#1a1a2e" width="200" height="112"/><text fill="#6C5CE7" font-size="40" x="100" y="65" text-anchor="middle" font-family="Arial">🎬</text></svg>'
        );
    };
    
    duration.textContent = formatDuration(data.duration);
    videoTitle.textContent = data.title;
    uploader.textContent = data.uploader;
    views.textContent = formatNumber(data.viewCount);

    // Render formats
    renderFormats('best');

    // Show results with animation
    results.classList.remove('hidden');
    results.querySelectorAll('.animate-slide-up').forEach(el => {
        el.style.animation = 'none';
        el.offsetHeight; // Trigger reflow
        el.style.animation = '';
    });

    // Scroll to results
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Render format options
function renderFormats(tab) {
    currentTab = tab;
    
    if (!currentData) return;

    // Update tabs
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelector(`.tab[data-type="${tab}"]`).classList.add('active');

    let formats = [];
    
    switch (tab) {
        case 'best':
            formats = currentData.formats.bestQuality;
            break;
        case 'video':
            // Mix video+audio and video-only formats, prioritize higher quality
            formats = [...currentData.formats.videoWithAudio, ...currentData.formats.videoOnly]
                .filter((f, i, arr) => arr.findIndex(x => x.quality === f.quality) === i)
                .sort((a, b) => {
                    const aHeight = parseInt(a.quality) || 0;
                    const bHeight = parseInt(b.quality) || 0;
                    return bHeight - aHeight;
                });
            break;
        case 'audio':
            formats = currentData.formats.audioOnly
                .filter((f, i, arr) => arr.findIndex(x => x.quality === f.quality) === i)
                .sort((a, b) => parseInt(b.quality) - parseInt(a.quality));
            
            // Add MP3 as the first option at the top
            formats.unshift({
                formatId: 'bestaudio[ext=mp3]',
                ext: 'mp3',
                quality: 'MP3',
                filesize: 0,
                formatNote: 'Best quality MP3'
            });
            break;
    }

    if (formats.length === 0) {
        formatList.innerHTML = `
            <div class="empty-state">
                <i class="fas fa-search"></i>
                <p>No formats available for this category</p>
            </div>
        `;
        return;
    }

    formatList.innerHTML = formats.map(f => {
        const filesize = f.filesize ? formatBytes(f.filesize) : 'Unknown size';
        const isAudio = tab === 'audio';
        const qualityLabel = isAudio ? `${f.quality} audio` : f.quality;
        const badge = f.formatNote || (f.fps > 30 ? `${f.fps}fps` : '');

        const hasAudio = f.acodec && f.acodec !== 'none';
        return `
            <div class="format-item" onclick="startDownload('${f.formatId}', '${tab}', '${f.ext}', ${hasAudio})">
                <div class="format-info">
                    <div class="format-quality">
                        ${isAudio ? '<i class="fas fa-music"></i>' : '<i class="fas fa-video"></i>'} 
                        ${qualityLabel}
                    </div>
                    <div class="format-details">
                        <span class="format-size">${filesize}</span>
                        <span class="format-ext">.${f.ext}</span>
                        ${badge ? `<span class="format-badge">${badge}</span>` : ''}
                    </div>
                </div>
                <button class="download-btn-small">
                    <i class="fas fa-download"></i>
                    Download
                </button>
            </div>
        `;
    }).join('');
}

// Switch between tabs
function switchTab(tab) {
    renderFormats(tab);
}

// Start download - stream directly to browser, no server file storage
async function startDownload(formatId, type, ext = '', hasAudio = false) {
    const url = videoUrlInput.value.trim();
    
    // Show download modal
    downloadModal.classList.remove('hidden');
    progressPercent.textContent = '0%';
    downloadStatus.textContent = 'Preparing download...';
    progressBar.style.width = '0%';
    updateProgressCircle(0);

    // Create abort controller
    downloadController = new AbortController();
    const cancelBtn = document.querySelector('.cancel-btn');
    cancelBtn.onclick = () => {
        if (downloadController) {
            downloadController.abort();
            closeDownloadModal();
        }
    };

    try {
        const response = await fetch(`${API_BASE}/api/download`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, formatId, type, ext, hasAudio }),
            signal: downloadController.signal
        });

        if (!response.ok) {
            // Try to parse error as JSON
            const contentType = response.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) {
                const errorData = await response.json();
                throw new Error(errorData.error || errorData.details || 'Download failed');
            }
            throw new Error(`Download failed with status ${response.status}`);
        }

        // Get filename from response headers
        const contentDisposition = response.headers.get('Content-Disposition');
        let filename = 'download.mp4';
        if (contentDisposition) {
            const match = contentDisposition.match(/filename\*?=UTF-8''(.+?)(?:;|$)/) || 
                         contentDisposition.match(/filename="?(.+?)"?$/);
            if (match) {
                filename = decodeURIComponent(match[1].replace(/"/g, '').trim());
            }
        }
        
        // Get total file size for progress tracking
        const contentLength = response.headers.get('Content-Length');
        const totalBytes = contentLength ? parseInt(contentLength) : 0;
        const xFilesize = response.headers.get('X-Filesize');
        const knownSize = totalBytes || (xFilesize ? parseInt(xFilesize) : 0);

        downloadStatus.textContent = 'Downloading to your browser...';

        // Stream the response and collect chunks
        const reader = response.body.getReader();
        const chunks = [];
        let receivedBytes = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            
            chunks.push(value);
            receivedBytes += value.length;

            // Update progress
            if (knownSize > 0) {
                const percent = Math.min(100, Math.round((receivedBytes / knownSize) * 100));
                updateProgressUI(percent, knownSize, receivedBytes);
            } else {
                // Indeterminate progress
                progressPercent.textContent = `${formatBytes(receivedBytes)}`;
                progressBar.style.width = '50%';
                downloadStatus.textContent = `Downloading... ${formatBytes(receivedBytes)}`;
            }
        }

        // Download complete - assemble blob and trigger save
        downloadStatus.textContent = 'Saving file...';
        progressPercent.textContent = '100%';
        progressBar.style.width = '100%';
        updateProgressCircle(100);

        // Create blob from chunks
        const blob = new Blob(chunks, { type: 'application/octet-stream' });
        
        // Trigger download
        triggerDownload(blob, filename);

        // Show success
        setTimeout(() => {
            downloadModal.classList.add('hidden');
            showSuccess(filename);
        }, 500);

    } catch (err) {
        if (err.name === 'AbortError') {
            return; // User cancelled
        }
        downloadStatus.textContent = `Error: ${err.message}`;
        downloadStatus.style.color = '#ff4757';
        setTimeout(() => {
            closeDownloadModal();
            downloadStatus.style.color = '';
        }, 2000);
    }
}

// Update UI progress
function updateProgressUI(percent, totalBytes, receivedBytes) {
    progressPercent.textContent = `${percent}%`;
    progressBar.style.width = `${percent}%`;
    updateProgressCircle(percent);
    
    const receivedStr = formatBytes(receivedBytes);
    const totalStr = formatBytes(totalBytes);
    downloadStatus.textContent = `Downloading... ${receivedStr} / ${totalStr}`;
}

// Update circular progress
function updateProgressCircle(percent) {
    const circle = document.querySelector('.progress-fill');
    if (circle) {
        const circumference = 282.74;
        const offset = circumference - (percent / 100) * circumference;
        circle.style.strokeDashoffset = offset;
    }
}

// Trigger browser download
function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Clean up the object URL after a delay
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Close download modal
function closeDownloadModal() {
    downloadModal.classList.add('hidden');
    progressPercent.textContent = '0%';
    progressBar.style.width = '0%';
    updateProgressCircle(0);
    downloadStatus.textContent = 'Preparing download...';
    downloadStatus.style.color = '';
    downloadController = null;
}

// Show success modal
function showSuccess(filename) {
    successFileName.textContent = filename;
    // Remove the download link from success modal since we already triggered download
    downloadLink.style.display = 'none';
    successModal.classList.remove('hidden');
}

// Close modals on background click
downloadModal.addEventListener('click', (e) => {
    if (e.target === downloadModal) {
        if (downloadController) {
            downloadController.abort();
        }
        closeDownloadModal();
    }
});

successModal.addEventListener('click', (e) => {
    if (e.target === successModal) {
        resetApp();
    }
});

// Reset app
function resetApp() {
    successModal.classList.add('hidden');
    results.classList.add('hidden');
    videoUrlInput.value = '';
    videoUrlInput.focus();
    currentData = null;
    // Restore download link in success modal for next use
    downloadLink.style.display = '';
}

// Clear error
function clearError() {
    error.classList.add('hidden');
}

// Show error
function showError(message) {
    errorMessage.textContent = message;
    error.classList.remove('hidden');
    results.classList.add('hidden');
}

// ============================
// NAVIGATION & UI FUNCTIONS
// ============================

// Mobile nav toggle
function toggleNav() {
    const navLinks = document.getElementById('navLinks');
    const navToggle = document.getElementById('navToggle');
    navLinks.classList.toggle('open');
    navToggle.classList.toggle('active');
}

// Close mobile nav when clicking a link
document.querySelectorAll('.nav-link').forEach(link => {
    link.addEventListener('click', () => {
        document.getElementById('navLinks').classList.remove('open');
        document.getElementById('navToggle').classList.remove('active');
    });
});

// Smooth scroll to section
function scrollToSection(sectionId) {
    const section = document.getElementById(sectionId);
    if (section) {
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    // Update active link
    document.querySelectorAll('.nav-link').forEach(l => l.classList.remove('active'));
    const activeLink = document.querySelector(`.nav-link[onclick*="${sectionId}"]`);
    if (activeLink) activeLink.classList.add('active');
}

// FAQ accordion toggle
function toggleFaq(btn) {
    const faqItem = btn.parentElement;
    const isActive = faqItem.classList.contains('active');
    
    // Close all other FAQ items
    document.querySelectorAll('.faq-item').forEach(item => {
        item.classList.remove('active');
    });
    
    // Toggle clicked item
    if (!isActive) {
        faqItem.classList.add('active');
    }
}

// Contact form handler
function handleContactForm(event) {
    event.preventDefault();
    const form = event.target;
    const submitBtn = form.querySelector('.contact-submit');
    const originalText = submitBtn.innerHTML;
    
    submitBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Sending...';
    submitBtn.disabled = true;
    
    // Simulate sending (in production, integrate with an email service)
    setTimeout(() => {
        submitBtn.innerHTML = '<i class="fas fa-check"></i> Sent Successfully!';
        submitBtn.style.background = 'linear-gradient(135deg, #00b894, #00D2D3)';
        
        setTimeout(() => {
            form.reset();
            submitBtn.innerHTML = originalText;
            submitBtn.style.background = '';
            submitBtn.disabled = false;
        }, 3000);
    }, 1500);
}

// Utility functions
function formatDuration(seconds) {
    if (!seconds) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    
    if (h > 0) {
        return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m}:${s.toString().padStart(2, '0')}`;
}

function formatNumber(num) {
    if (!num) return '0';
    if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
    return num.toString();
}

function formatBytes(bytes) {
    if (!bytes) return 'Unknown';
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(2) + ' KB';
    return bytes + ' B';
}