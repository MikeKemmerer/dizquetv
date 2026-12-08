const i18nextMiddleware = require('i18next-http-middleware/cjs');
const translations = require('../../locales/server/en.json');

module.exports = function configureServerI18n(i18next) {
    return i18next
        .use(i18nextMiddleware.LanguageDetector)
        .init({
            initImmediate: false,
            lng: 'en',
            fallbackLng: 'en',
            supportedLngs: ['en'],
            preload: ['en'],
            resources: {
                en: {
                    translation: translations
                }
            }
        });
};
