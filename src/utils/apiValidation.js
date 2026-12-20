const validator = require('validator');
const mongoose = require('mongoose');

// Request bodies are checked with zod in src/schemas (#14). What is left here:
// the image data-URI test (old apps' uploads) and the audit-log check.

// Raster formats only. SVG/EPS/PDF are excluded because they can carry scripts.
const ALLOWED_IMAGE_DATA_URI = /^data:image\/(png|jpe?g|webp|gif|avif|heic|heif|bmp|tiff?);base64,/i;
const isAllowedImageDataUri = (str) => typeof str === 'string' && ALLOWED_IMAGE_DATA_URI.test(str);

const logValidation = (data) => {
    const { action, description, meta, performedBy, targetUser, group, expense } = data;

    if (action && !validator.isLength(action, { min: 3 })) {
        throw new Error("Action should a string and should more than 3 character");
    } else if (description && !validator.isLength(description, { min: 10 })) {
        throw new Error("Description should be more than 10 characters");
    } else if (meta && Object.prototype.toString.call(meta) !== '[object Object]') {
        throw new Error("Invalid meta Data");
    } else if (performedBy && !mongoose.isValidObjectId(performedBy)) {
        throw new Error("CreatedBy is not Valid ObjectId");
    } else if (targetUser && !mongoose.isValidObjectId(targetUser)) {
        throw new Error("targetUser is not Valid ObjectId");
    } else if (group && !mongoose.isValidObjectId(group)) {
        throw new Error("Group is not a valid ObjectId");
    } else if (expense && !mongoose.isValidObjectId(expense)) {
        throw new Error("Expense is not a valid ObjectId");
    }

}

module.exports = {
    isAllowedImageDataUri,
    logValidation,
};
