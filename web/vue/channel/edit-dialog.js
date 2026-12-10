const { h, onBeforeUnmount, onMounted, ref } = require('vue')

module.exports = {
    name: 'ChannelEditDialog',
    props: { title: String },
    emits: ['close'],
    setup(props, { slots, emit }) {
        const element = ref(null)
        onMounted(() => {
            if (element.value && element.value.showModal) element.value.showModal()
        })
        onBeforeUnmount(() => {
            if (element.value && element.value.open) element.value.close()
        })
        return () => h('dialog', {
            ref: element, class: 'channel-edit-dialog', 'aria-label': props.title,
            onCancel: () => emit('close'),
        }, [
            h('div', { class: 'channel-edit-dialog-body' }, [
                h('h1', props.title), slots.default ? slots.default() : null,
            ]),
            h('footer', { class: 'channel-edit-dialog-actions action-group' }, slots.actions ? slots.actions() : [
                h('button', { type: 'button', class: 'btn btn-secondary', autofocus: true, onClick: () => emit('close') }, 'Keep editing'),
            ]),
        ])
    },
}
