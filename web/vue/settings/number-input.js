// Match Angular's number input parser: empty is null, bad input is undefined.
module.exports = function setNumberInput(settings, key, event) {
    const input = event.target;
    if (input.validity && (input.validity.badInput || input.validity.typeMismatch)) {
        settings[key] = undefined;
    } else if (input.value === '') {
        settings[key] = null;
    } else {
        const value = Number(input.value);
        settings[key] = Number.isFinite(value) ? value : undefined;
    }
};
