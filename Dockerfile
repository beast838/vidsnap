# Use official Python image as base (needed for yt-dlp via pip)
FROM python:3.12-slim

# Install Node.js 20
RUN apt-get update && apt-get install -y \
    curl \
    gnupg \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y nodejs \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Install ffmpeg
RUN apt-get update && apt-get install -y ffmpeg && apt-get clean && rm -rf /var/lib/apt/lists/*

# Install yt-dlp via pip
RUN pip install --no-cache-dir yt-dlp

# Verify installations
RUN node --version && npm --version && ffmpeg -version && yt-dlp --version

# Create app directory
WORKDIR /app

# Copy package.json and install dependencies
COPY package*.json ./
RUN npm install --production

# Copy the rest of the application
COPY . .

# Create temp directory
RUN mkdir -p temp

# Expose the port
EXPOSE 3001

# Start the server
CMD ["node", "server.js"]