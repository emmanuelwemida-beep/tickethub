const jwt = require('jsonwebtoken');
const config = require('./config');
const { Organizer } = require('./models');
const { unauthorized } = require('./errors');

const sign = (organizer) => jwt.sign({ sub: organizer.id }, config.jwtSecret, { expiresIn: '7d' });

async function requireOrganizer(req, res, next) {
  const [scheme, token] = String(req.get('authorization') || '').split(' ');
  if (scheme !== 'Bearer' || !token) return next(unauthorized('Log in and send "Authorization: Bearer <token>".'));
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(unauthorized('Your session is invalid or has expired. Log in again.'));
  }
  const organizer = await Organizer.findById(payload.sub);
  if (!organizer) return next(unauthorized());
  req.organizer = organizer;
  return next();
}

module.exports = { sign, requireOrganizer };
