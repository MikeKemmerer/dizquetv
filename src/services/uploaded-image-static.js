const express = require('express');
const path = require('path');

const rasterExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico']);

module.exports = function uploadedImageStatic(directory) {
    return express.static(directory, {
        setHeaders(res, filename) {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; script-src 'none'");
            if (!rasterExtensions.has(path.extname(filename).toLowerCase())) {
                res.setHeader('Content-Type', 'application/octet-stream');
                res.setHeader('Content-Disposition', 'attachment');
            }
        }
    });
};
