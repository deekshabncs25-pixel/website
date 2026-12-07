require('dotenv').config();
const nodemailer = require('nodemailer');
console.log('MAIL_USER:', process.env.MAIL_USER);
console.log('MAIL_PASS length:', (process.env.MAIL_PASS || '').length);
const t = nodemailer.createTransport({ service: 'gmail',
  auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS } });
t.sendMail({ from: process.env.MAIL_USER, to: process.env.MAIL_USER,
  subject: 'Campus Connect test', text: 'It works!' })
  .then(() => console.log('SENT OK. Check your inbox and Spam.'))
  .catch(e => console.log('FAILED:', e.message));