const { createApp } = require('vue')

function createDirective(component) {
    return function (dizquetv) {
        return {
            restrict: 'E',
            link(scope, element) {
                const app = createApp(component, { dizquetv })
                app.mount(element[0])
                scope.$on('$destroy', () => app.unmount())
            }
        }
    }
}

const Player = require('./player')
const Library = require('./library')
const Guide = require('../guide')

module.exports = {
    Player,
    Library,
    Guide,
    playerDirective: createDirective(Player),
    libraryDirective: createDirective(Library),
    guideDirective: createDirective(Guide)
}
