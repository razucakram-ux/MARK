const fs = require('fs');
const path = require('path');
const serverPath = path.join(__dirname, 'server.js');

if (fs.existsSync(serverPath)) {
    let content = fs.readFileSync(serverPath, 'utf8');
    
    // Palitan ang baseBudgets ng mga zero values
    content = content.replace(/'BSIS':\s*\d+/, "'BSIS': 0")
                     .replace(/'BSCRIM':\s*\d+/, "'BSCRIM': 0")
                     .replace(/'BSBA':\s*\d+/, "'BSBA': 0")
                     .replace(/'BSED':\s*\d+/, "'BSED': 0")
                     .replace(/BSIS:\s*\d+/, "BSIS: 0")
                     .replace(/BSCRIM:\s*\d+/, "BSCRIM: 0")
                     .replace(/BSBA:\s*\d+/, "BSBA: 0")
                     .replace(/BSED:\s*\d+/, "BSED: 0");

    fs.writeFileSync(serverPath, content, 'utf8');
    console.log('Tagumpay! Ginawa nang 0.00 ang mga naka-encode na allocated balance sa server.js.');
}
