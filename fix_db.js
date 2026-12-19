const fs = require('fs');
const path = require('path');
const EXPENSES_FILE = path.join(__dirname, 'expenses.json');

// Burahin o i-wipe out nang buo ang laman ng database para maging malinis at zero ang lahat
fs.writeFileSync(EXPENSES_FILE, JSON.stringify([], null, 2), 'utf8');
console.log('Tagumpay! Ganap nang nilinis ang expenses.json database.');
