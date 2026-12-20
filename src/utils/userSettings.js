// User settings (#12). A setting is stored only once the user changes it;
// anything missing (every account made before #12) reads as its default.

// Built-in category ids; mirrors CATEGORIES in client/src/helpers/categories.js.
const CATEGORY_IDS = [
    'foodDining',
    'groceries',
    'transport',
    'rent',
    'utilities',
    'shopping',
    'entertainment',
    'health',
    'travel',
    'education',
    'other',
];

// Notification kinds a user can turn off. Personal notifications ("someone
// changed an expense you recorded or paid", "you are the new owner") are
// always sent and have no switch.
const NOTIFICATION_KEYS = ['groupExpenses', 'settlements', 'lendBorrow', 'groupMembers'];

const DEFAULTS = Object.freeze({
    defaultCategory: null, // null = the last category used (stored on the device)
    notifications: Object.freeze(Object.fromEntries(NOTIFICATION_KEYS.map((k) => [k, true]))),
});

// Full settings for a user document or plain object, defaults filled in.
const settingsFor = (user) => {
    const stored = user?.settings || {};
    const storedNotes = stored.notifications || {};
    const notifications = {};
    for (const key of NOTIFICATION_KEYS) {
        notifications[key] = typeof storedNotes[key] === 'boolean' ? storedNotes[key] : DEFAULTS.notifications[key];
    }
    const defaultCategory = CATEGORY_IDS.includes(stored.defaultCategory) ? stored.defaultCategory : null;
    return { defaultCategory, notifications };
};

class SettingsError extends Error {
    constructor(message) {
        super(message);
        this.status = 400;
    }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Turns a PATCH body into a $set / $unset on dotted paths, so changing one
// setting never overwrites another. Throws SettingsError for anything unknown.
const settingsUpdate = (body) => {
    if (!isPlainObject(body)) throw new SettingsError('Settings must be an object');
    const $set = {};
    const $unset = {};
    for (const key of Object.keys(body)) {
        if (key === 'defaultCategory') {
            const v = body.defaultCategory;
            if (v === null) $unset['settings.defaultCategory'] = 1;
            else if (CATEGORY_IDS.includes(v)) $set['settings.defaultCategory'] = v;
            else throw new SettingsError('Unknown category');
        } else if (key === 'notifications') {
            const notes = body.notifications;
            if (!isPlainObject(notes)) throw new SettingsError('notifications must be an object');
            for (const nk of Object.keys(notes)) {
                if (!NOTIFICATION_KEYS.includes(nk)) throw new SettingsError(`Unknown notification setting: ${nk}`);
                if (typeof notes[nk] !== 'boolean') throw new SettingsError(`${nk} must be true or false`);
                $set[`settings.notifications.${nk}`] = notes[nk];
            }
        } else {
            throw new SettingsError(`Unknown setting: ${key}`);
        }
    }
    if (!Object.keys($set).length && !Object.keys($unset).length) throw new SettingsError('Nothing to update');
    const update = {};
    if (Object.keys($set).length) update.$set = $set;
    if (Object.keys($unset).length) update.$unset = $unset;
    return update;
};

// Is this kind of notification on for the user? (lean user with `settings`)
const wants = (user, key) => settingsFor(user).notifications[key] !== false;

module.exports = { CATEGORY_IDS, NOTIFICATION_KEYS, DEFAULTS, settingsFor, settingsUpdate, SettingsError, wants };
