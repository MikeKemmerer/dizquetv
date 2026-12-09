const path = require('path');

module.exports = function safeUploadName(name) {
    if (
        typeof name !== 'string'
        || name.length === 0
        || name === '.'
        || name === '..'
        || /[\/\\\0]/.test(name)
        || path.basename(name) !== name
    ) {
        return null;
    }

    return name;
};
