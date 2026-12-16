const mongoose = require('mongoose');

// Runs fn(session) in a MongoDB transaction: every write that passes
// { session } is kept together or not at all. Mongoose retries transient
// transaction errors. Atlas clusters (replica sets) support transactions.
const withTransaction = (fn) => mongoose.connection.transaction((session) => fn(session));

module.exports = { withTransaction };
