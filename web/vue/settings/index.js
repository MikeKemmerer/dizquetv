const components = {
    PlexSettings: require('./plex-settings'),
    FfmpegSettings: require('./ffmpeg-settings'),
    XmltvSettings: require('./xmltv-settings'),
    HdhrSettings: require('./hdhr-settings')
};

module.exports = {
    ...components,
    ...require('./bridge')
};
