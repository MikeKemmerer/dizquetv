const express = require('express');
const path = require('path');

const rasterExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico']);
const rasterTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif', 'image/x-icon', 'image/vnd.microsoft.icon']);

function setImageHeaders(res, inline) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; script-src 'none'");
    if (!inline) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', 'attachment');
    }
}

module.exports = function imageStatic(directory) {
    return express.static(directory, {
        setHeaders(res, filename) {
            const relativePath = path.relative(directory, filename);
            if (relativePath.split(path.sep)[0].toLowerCase() === 'uploads') {
                setImageHeaders(res, rasterExtensions.has(path.extname(filename).toLowerCase()));
            }
        }
    });
};

module.exports.cached = function cachedImageStatic(directory) {
    return express.static(directory, {
        setHeaders(res) {
            const contentType = String(res.getHeader('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
            setImageHeaders(res, rasterTypes.has(contentType));
        }
    });
};
