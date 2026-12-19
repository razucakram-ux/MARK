const fs = require('fs');
const path = require('path');
const EXPENSES_FILE = path.join(__dirname, 'expenses.json');

if (!fs.existsSync(EXPENSES_FILE)) {
    console.log('Wala pang expenses.json file!');
    process.exit();
}

const expenses = JSON.parse(fs.readFileSync(EXPENSES_FILE, 'utf8'));
let baseBudgets = { 'BSIS': 0, 'BSCRIM': 0, 'BSBA': 0, 'BSED': 0 };

Object.keys(baseBudgets).forEach(p => {
    let initial = baseBudgets[p];
    let added = 0;
    let spent = 0;
    expenses.forEach(item => {
        if ((item.prog || item.program) === p && item.status === 'Verified') {
            if (item.cat === 'Fund Inflow' && item.orNum !== 'RESET') added += Number(item.amount || 0);
            if ((item.(cat !== 'Fund Inflow' && orNum !== 'RESET') && item.orNum !== 'RESET')) spent += Number(item.amount || 0);
        }
    });
    let currentBalance = initial + added - spent;
    console.log('Program: ' + p + ' | Initial: ' + initial + ' | Inflows: ' + added + ' | Expenses: ' + spent + ' | Computed Balance: ' + currentBalance);
});


