CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  password VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  program VARCHAR(100),
  role VARCHAR(50),
  title VARCHAR(100),
  status VARCHAR(50) DEFAULT 'Pending'
);
CREATE TABLE IF NOT EXISTS expenses (
  id VARCHAR(64) PRIMARY KEY,
  date VARCHAR(32),
  prog VARCHAR(100),
  cat VARCHAR(100),
  orNum VARCHAR(100),
  part VARCHAR(255),
  amount DECIMAL(12,2),
  status VARCHAR(50),
  receipt VARCHAR(255),
  approved_at DATETIME NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  sender VARCHAR(255), recipient VARCHAR(255), text TEXT, time VARCHAR(32)
);
CREATE TABLE IF NOT EXISTS announcements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255), body TEXT, author VARCHAR(255),
  targetProgram VARCHAR(100), date VARCHAR(64), confirmations TEXT NULL
);
INSERT IGNORE INTO users (email,password,name,program,role,title,status)
VALUES ('admin@emc.edu.ph','admin123','System Administrator','ALL','admin','Administrator','Approved');
