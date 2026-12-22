require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const path = require('path');

const db = require('./db-postgres');
const { formaterMontant, formaterPeriode } = require('./utils/helpers');
const { csrfToken, csrfProtection } = require('./middleware/csrf');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const planteurRoutes = require('./routes/planteur');

const app = express();
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.locals.formaterMontant = formaterMontant;
app.locals.formaterPeriode = formaterPeriode;
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure || process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
app.use(express.static(path.join(__dirname, '..', 'public')));

if (!process.env.SESSION_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('SESSION_SECRET doit etre defini en production.');
}

app.use(session({
  store: new PgSession({
    pool: db,
    tableName: 'user_sessions',
    createTableIfMissing: true,
    pruneSessionInterval: 60 * 15,
  }),
  name: 'hevea.sid',
  secret: process.env.SESSION_SECRET || 'change-moi-en-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    domain: process.env.SESSION_COOKIE_DOMAIN || undefined,
    maxAge: 1000 * 60 * 60 * 8,
  },
}));

app.use(csrfToken);
app.use(csrfProtection);

app.get('/', (req, res) => {
  if (req.session.adminId) return res.redirect('/admin');
  if (req.session.planteurId) return res.redirect('/planteur');
  res.render('accueil');
});
app.use('/', authRoutes);
app.use('/admin', adminRoutes);
app.use('/planteur', planteurRoutes);
app.get('/ping', (req, res) => res.status(200).send('OK'));
app.use((req, res) => res.status(404).send('Page introuvable.'));
app.use((err, req, res, next) => {
  console.error('[hevea-app] Erreur serveur:', err.message);
  if (res.headersSent) return next(err);
  res.status(500).send('Une erreur interne est survenue. Réessayez plus tard.');
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => console.log('[hevea-app] Serveur démarré sur le port ' + PORT));
const arreter = async () => {
  server.close(async () => {
    await db.end().catch(() => {});
    process.exit(0);
  });
};
process.on('SIGTERM', arreter);
process.on('SIGINT', arreter);
