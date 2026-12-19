const fs = require('fs');
const path = require('path');
const EXPENSES_FILE = path.join(__dirname, 'expenses.json');

// Tanggalin o linisin ang lahat ng laman ng expenses.json para maging malinis at 0 lahat
fs.writeFileSync(EXPENSES_FILE, JSON.stringify([], null, 2), 'utf8');
console.log('Tagumpay! Nilinis ang lahat ng expenses para maging zero ang disbursed at active balance.');
