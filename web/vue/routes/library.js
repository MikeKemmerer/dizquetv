const { h } = require('vue')

module.exports = {
    name: 'LibraryRoute',
    props: { dizquetv: { type: Object, required: true } },
    render() {
        return h('div', { class: 'container' }, [
            h('div', { class: 'row gy-15' }, [
                h('div', { class: 'col' }, [
                    h('h5', 'Library'),
                    h('p', 'Components that will allow you to organize your media library to help with the creation of channels that do things the way you want.')
                ])
            ]),
            h('div', { class: 'row' }, [
                h('div', { class: 'col-md-auto' }, [
                    h('div', { class: 'card', style: { width: '18rem' } }, [
                        h('div', { class: 'card-body' }, [
                            h('h5', { class: 'card-title' }, [
                                h('a', { href: '#!/filler', class: 'card-link' }, 'Filler...')
                            ]),
                            h('p', { class: 'card-text' }, [
                                'Filler lists are collections of videos that you may want to play during ',
                                h('i', "'flex'"),
                                ' time segments. Flex is time within a channel that does not have a program scheduled (Usually used for padding).'
                            ])
                        ])
                    ])
                ]),
                h('div', { class: 'col-md-auto' }, [
                    h('div', { class: 'card', style: { width: '18rem' } }, [
                        h('div', { class: 'card-body' }, [
                            h('h5', { class: 'card-title' }, [
                                h('a', { href: '#!/custom-shows', class: 'card-link' }, 'Custom Shows....')
                            ]),
                            h('p', { class: 'card-text' }, 'Custom Shows are sequences of videos that represent a episodes of a virtual TV show. When you add these shows to a channel, the schedule tools will treat the videos as if they belonged to a single TV show.')
                        ])
                    ])
                ])
            ])
        ])
    }
}
