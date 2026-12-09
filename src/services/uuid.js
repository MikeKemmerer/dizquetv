const { uuid4, nodeCrypto } = require('random-js');

module.exports = () => uuid4(nodeCrypto);
