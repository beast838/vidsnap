#!/bin/bash
# ============================================
# VidSnap - Hostinger VPS Deployment Script
# ============================================
# Run this script on your Hostinger VPS to deploy the application.
# Usage: bash deploy.sh
# ============================================

set -e

echo "=========================================="
echo "  VidSnap - Hostinger VPS Deployment"
echo "=========================================="

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Check if running as root
if [ "$EUID" -ne 0 ]; then
    echo -e "${RED}Please run as root (use sudo)${NC}"
    exit 1
fi

# Step 1: Update system
echo -e "\n${YELLOW}[1/7] Updating system packages...${NC}"
apt-get update -y && apt-get upgrade -y

# Step 2: Install Docker
echo -e "\n${YELLOW}[2/7] Installing Docker...${NC}"
if ! command -v docker &> /dev/null; then
    curl -fsSL https://get.docker.com | sh
    systemctl enable docker
    systemctl start docker
    echo -e "${GREEN}Docker installed successfully${NC}"
else
    echo -e "${GREEN}Docker already installed${NC}"
fi

# Step 3: Install Docker Compose
echo -e "\n${YELLOW}[3/7] Installing Docker Compose...${NC}"
if ! command -v docker-compose &> /dev/null; then
    curl -L "https://github.com/docker/compose/releases/latest/download/docker-compose-$(uname -s)-$(uname -m)" -o /usr/local/bin/docker-compose
    chmod +x /usr/local/bin/docker-compose
    echo -e "${GREEN}Docker Compose installed successfully${NC}"
else
    echo -e "${GREEN}Docker Compose already installed${NC}"
fi

# Step 4: Install Git
echo -e "\n${YELLOW}[4/7] Installing Git...${NC}"
if ! command -v git &> /dev/null; then
    apt-get install -y git
    echo -e "${GREEN}Git installed successfully${NC}"
else
    echo -e "${GREEN}Git already installed${NC}"
fi

# Step 5: Clone or update the repository
echo -e "\n${YELLOW}[5/7] Setting up application...${NC}"
APP_DIR="/opt/vidsnap"

if [ -d "$APP_DIR" ]; then
    echo "Updating existing repository..."
    cd "$APP_DIR"
    git pull origin main
else
    echo "Cloning repository..."
    git clone https://github.com/beast838/vidsnap.git "$APP_DIR"
    cd "$APP_DIR"
fi

# Step 6: Create .env file if it doesn't exist
echo -e "\n${YELLOW}[6/7] Configuring environment...${NC}"
if [ ! -f "$APP_DIR/.env" ]; then
    cat > "$APP_DIR/.env" << 'EOF'
# Server Port
PORT=3001

# Temp directory for processing
TEMP_DIR=/app/temp

# yt-dlp binary path (auto-detected in Docker)
YT_DLP_PATH=yt-dlp

# FFmpeg binary path (auto-detected in Docker)
FFMPEG_PATH=ffmpeg
EOF
    echo -e "${GREEN}.env file created${NC}"
else
    echo -e "${GREEN}.env file already exists${NC}"
fi

# Step 7: Build and start the container
echo -e "\n${YELLOW}[7/7] Building and starting container...${NC}"
docker-compose down 2>/dev/null || true
docker-compose up -d --build

echo -e "\n=========================================="
echo -e "${GREEN}  Deployment Complete!${NC}"
echo "=========================================="
echo ""
echo "  Application URL: http://$(hostname -I | awk '{print $1}'):3001"
echo "  Health Check:    http://$(hostname -I | awk '{print $1}'):3001/health"
echo ""
echo "  Useful commands:"
echo "    docker-compose logs -f        # View logs"
echo "    docker-compose restart        # Restart"
echo "    docker-compose down           # Stop"
echo "    docker-compose up -d --build  # Rebuild & start"
echo ""
echo "  To update:"
echo "    cd $APP_DIR && git pull && docker-compose up -d --build"
echo "=========================================="