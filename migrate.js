const fs = require('fs');
const path = require('path');
const mysql = require('mysql2');

const db = mysql.createConnection({
    host: 'localhost',
    user: 'root',
    password: '',
    database: 'emc_fintrack'
});

db.connect(err => {
    if (err) {
        console.error('Error:', err);
        return;
    }
    console.log('Connected to MySQL!');
    
    ['expenses', 'users', 'messages', 'announcements'].forEach(table => {
        const file = path.join(__dirname, table + '.json');
        if (fs.existsSync(file)) {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            data.forEach(item => {
                db.query('INSERT IGNORE INTO ' + table + ' SET ?', item, (err) => {});
            });
            console.log('Migrated: ' + table);
        }
    });

    setTimeout(() => {
        console.log('Migration Complete!');
        db.end();
    }, 2000);
});