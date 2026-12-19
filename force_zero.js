const fs = require('fs');
const path = require('path');
const EXPENSES_FILE = path.join(__dirname, 'expenses.json');

let expenses = [];
if (fs.existsSync(EXPENSES_FILE)) {
    try {
        expenses = JSON.parse(fs.readFileSync(EXPENSES_FILE, 'utf8'));
    } catch (e) {
        expenses = [];
    }
}

// Alisin muna ang mga lumang RESET entries para maiwasan ang doble-doble
expenses = expenses.filter(item => item.orNum !== 'RESET');

let baseBudgets = { 'BSIS': 0, 'BSCRIM': 0, 'BSBA': 0, 'BSED': 0 };

Object.keys(baseBudgets).forEach(p => {
    let initial = baseBudgets[p];
    let added = 0;
    let spent = 0;
    
    expenses.forEach(item => {
        if ((item.prog || item.program) === p && item.status === 'Verified') {
            if (item.cat === 'Fund Inflow') {
                added += Number(item.amount || 0);
            } else {
                spent += Number(item.amount || 0);
            }
        }
    });

    let currentBalance = initial + added - spent;
    
    if (currentBalance > 0) {
        expenses.unshift({
            id: 'RESET-' + p + '-' + Date.now(),
            date: new Date().toISOString().split('T')[0],
            prog: p,
            amount: currentBalance,
            part: "Administrative Fund Reset to Zero (" + p + ")",
            status: 'Verified',
            cat: 'Expense Adjustment',
            orNum: 'RESET',
            receipt: null
        });
    }
});

fs.writeFileSync(EXPENSES_FILE, JSON.stringify(expenses, null, 2), 'utf8');
console.log('Tagumpay! Lahat ng pondo ay sapilitang na-reset na sa 0.00.');

