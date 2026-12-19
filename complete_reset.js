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

// Alisin ang lahat ng lumang RESET adjustments
expenses = expenses.filter(item => item.orNum !== 'RESET');

let baseBudgets = { 'BSIS': 0, 'BSCRIM': 0, 'BSBA': 0, 'BSED': 0 };

Object.keys(baseBudgets).forEach(p => {
    let initial = baseBudgets[p];
    let added = 0;
    let spent = 0;
    
    // Kalkulahin ang kasalukuyang total inflows at expenses para sa programang ito
    expenses.forEach(item => {
        if ((item.prog || item.program) === p && item.status === 'Verified') {
            if (item.cat === 'Fund Inflow') {
                added += Number(item.amount || 0);
            } else {
                spent += Number(item.amount || 0);
            }
        }
    });

    // Ang adjustment ay kailangang magbalanse para ang kabuuang pondo at disbursed ay maging zero-out / balanse sa initial
    let netBalance = initial + added - spent;
    
    if (netBalance !== 0) {
        expenses.unshift({
            id: 'RESET-' + p + '-' + Date.now(),
            date: new Date().toISOString().split('T')[0],
            prog: p,
            amount: netBalance,
            part: "Total Complete Reset to Zero (" + p + ")",
            status: 'Verified',
            cat: netBalance > 0 ? 'Expense Adjustment' : 'Fund Inflow',
            orNum: 'RESET',
            receipt: null
        });
    }
});

fs.writeFileSync(EXPENSES_FILE, JSON.stringify(expenses, null, 2), 'utf8');
console.log('Tagumpay! Lahat ng pondo, inflows, at disbursed ay ganap nang na-reset at ginawang 0.00.');

