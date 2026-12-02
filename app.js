var createError = require('http-errors');
var express = require('express');
var path = require('path');
var logger = require('morgan');
var hbs = require('hbs');
const crypto = require('crypto');
const port = process.env.PORT || 3000;



require('dotenv').config(); 
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });
const scrypt = require('util').promisify(crypto.scrypt);
const SESSION_COOKIE_NAME = 'ff_session';
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production.');
}

var app = express();

app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'hbs');
hbs.registerPartials(path.join(__dirname, 'views', 'partials'));

app.use(logger('dev'));
app.use(express.urlencoded({ extended: false })); 
app.use(express.static(path.join(__dirname, 'public')));

function getSessionPersonId(req) {
  const cookieHeader = req.headers.cookie || '';
  const sessionCookie = cookieHeader.split(';').map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(SESSION_COOKIE_NAME + '='));
  if (!sessionCookie) {
    return null;
  }

  let token;
  try {
    token = decodeURIComponent(sessionCookie.slice(SESSION_COOKIE_NAME.length + 1));
  } catch (err) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) ||
    !/^[a-f0-9]{64}$/i.test(parts[2])) {
    return null;
  }

  const personId = Number(parts[0]);
  const expiresAt = Number(parts[1]);
  if (!Number.isSafeInteger(personId) || personId < 1 ||
    !Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
    return null;
  }

  const expectedSignature = crypto.createHmac('sha256', SESSION_SECRET)
    .update(parts[0] + '.' + parts[1])
    .digest('hex');
  const supplied = Buffer.from(parts[2], 'hex');
  const expected = Buffer.from(expectedSignature, 'hex');
  return crypto.timingSafeEqual(supplied, expected) ? personId : null;
}

function setSessionCookie(res, personId) {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS;
  const payload = personId + '.' + expiresAt;
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    SESSION_COOKIE_NAME + '=' + encodeURIComponent(payload + '.' + signature) +
      '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + SESSION_MAX_AGE_SECONDS + secure
  );
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    SESSION_COOKIE_NAME + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + secure
  );
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = (await scrypt(password, salt, 64)).toString('hex');
  return salt + ':' + passwordHash;
}

async function verifyPassword(password, passwordHash) {
  if (typeof passwordHash !== 'string') {
    return false;
  }

  const [salt, storedHash, extra] = passwordHash.split(':');
  if (extra || !/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{128}$/.test(storedHash)) {
    return false;
  }

  const candidateHash = await scrypt(password, salt, 64);
  return crypto.timingSafeEqual(candidateHash, Buffer.from(storedHash, 'hex'));
}

async function getCurrentPerson(req) {
  const personId = getSessionPersonId(req);
  if (!personId) {
    return null;
  }

  const person = await prisma.person.findUnique({
    where: { id: personId },
    select: { id: true, name: true, email: true, age: true, birthDate: true }
  });
  if (person) {
    person.age = getPersonAge(person);
  }
  return person;
}

function getTodayDateString() {
  return new Date().toISOString().slice(0, 10);
}

function parseBirthDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    value > getTodayDateString()) {
    return null;
  }

  const birthDate = new Date(value + 'T00:00:00.000Z');
  return Number.isNaN(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== value
    ? null
    : birthDate;
}

function calculateAge(birthDate) {
  const today = new Date();
  let age = today.getUTCFullYear() - birthDate.getUTCFullYear();
  if (today.getUTCMonth() < birthDate.getUTCMonth() ||
    (today.getUTCMonth() === birthDate.getUTCMonth() &&
      today.getUTCDate() < birthDate.getUTCDate())) {
    age -= 1;
  }
  return age;
}

function getPersonAge(person) {
  return person.birthDate ? calculateAge(person.birthDate) : person.age;
}

function getSubmittedCodes(value) {
  const codes = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (codes.some(code => typeof code !== 'string' || !/^[A-Z]{3}$/.test(code))) {
    return null;
  }
  return [...new Set(codes)];
}

function getAuthMessage(errorCode) {
  if (typeof errorCode !== 'string') {
    return '';
  }

  const messages = {
    'signup-invalid': 'Enter your first and last name, a valid email, a birthday resulting in an age from 0 to 100, and a password of no more than 200 characters.',
    'email-in-use': 'An account with that email already exists.',
    'login-invalid': 'The email or password is incorrect.',
    'login-required': 'Log in to view your account.',
    'profile-invalid': 'Your country selections could not be saved. Check your selections and try again.',
    'account-invalid': 'Enter a name and valid email. Any birthday provided must result in an age from 0 to 100.',
    'password-invalid': 'Enter your current password and matching new passwords of no more than 200 characters.',
    'current-password-invalid': 'The current password is incorrect.'
  };
  return Object.prototype.hasOwnProperty.call(messages, errorCode) ? messages[errorCode] : '';
}

function getAccountNotice(updateCode) {
  const notices = {
    profile: 'Your account details have been updated.',
    password: 'Your password has been changed.'
  };
  return typeof updateCode === 'string' && Object.prototype.hasOwnProperty.call(notices, updateCode)
    ? notices[updateCode]
    : '';
}

const AGE_OPTIONS = Array.from({ length: 83 }, function (_, index) {
  return index + 18;
});

const AGE_GROUPS = [
  { label: '0-17', matches: age => age <= 17 },
  { label: '18-34', matches: age => age >= 18 && age <= 34 },
  { label: '35-64', matches: age => age >= 35 && age <= 64 },
  { label: '65+', matches: age => age >= 65 }
];

async function getCountryVisitStats() {
  const countries = await prisma.country.findMany({
    orderBy: { name: 'asc' },
    include: {
      people: {
        select: { person: { select: { age: true, birthDate: true } } }
      },
      wantedBy: {
        select: { person: { select: { age: true, birthDate: true } } }
      }
    }
  });

  return countries.map(country => {
    const ageGroups = Object.fromEntries(
      AGE_GROUPS.map(group => [
        group.label,
        country.people.filter(entry => group.matches(getPersonAge(entry.person))).length
      ])
    );
    const wantedAgeGroups = Object.fromEntries(
      AGE_GROUPS.map(group => [
        group.label,
        country.wantedBy.filter(entry => group.matches(getPersonAge(entry.person))).length
      ])
    );

    return {
      code: country.code,
      name: country.name,
      visits: country.people.length,
      wants: country.wantedBy.length,
      ageGroups: ageGroups,
      wantedAgeGroups: wantedAgeGroups
    };
  });
}

async function getAccountPerson(personId) {
  const person = await prisma.person.findUnique({
    where: { id: personId },
    select: {
      name: true,
      age: true,
      birthDate: true,
      email: true,
      dashboardToken: true,
      countries: {
        select: {
          country: {
            select: {
              code: true,
              name: true,
              _count: { select: { people: true, wantedBy: true } }
            }
          }
        },
        orderBy: { country: { name: 'asc' } }
      },
      wantedCountries: {
        select: {
          country: {
            select: {
              code: true,
              name: true,
              _count: { select: { people: true, wantedBy: true } }
            }
          }
        },
        orderBy: { country: { name: 'asc' } }
      }
    }
  });
  if (person) {
    person.age = getPersonAge(person);
  }
  return person;
}

app.get('/', async function (req, res, next) {
  try {
    const dashboardToken = typeof req.query.person === 'string' ? req.query.person : '';
    if (dashboardToken) {
      const person = await prisma.person.findUnique({
        where: { dashboardToken: dashboardToken },
        select: {
          name: true,
          age: true,
          birthDate: true,
          dashboardToken: true,
          countries: {
            select: {
              country: {
                select: {
                  code: true,
                  name: true,
                  _count: { select: { people: true, wantedBy: true } }
                }
              }
            },
            orderBy: { country: { name: 'asc' } }
          },
          wantedCountries: {
            select: {
              country: {
                select: {
                  code: true,
                  name: true,
                  _count: { select: { people: true, wantedBy: true } }
                }
              }
            },
            orderBy: { country: { name: 'asc' } }
          }
        }
      });

      if (person) {
        person.age = getPersonAge(person);
        const countryCounts = await getCountryVisitStats();
        const visitedCodes = new Set(person.countries.map(entry => entry.country.code));
        const wantedCodes = new Set(person.wantedCountries.map(entry => entry.country.code));
        return res.render('index', {
          title: 'Countries Visited',
          countries: countryCounts.map(country => Object.assign({}, country, {
            isVisited: visitedCodes.has(country.code),
            isWanted: wantedCodes.has(country.code)
          })),
          ageOptions: AGE_OPTIONS,
          countryCountsJSON: JSON.stringify(countryCounts),
          countryTotal: countryCounts.length,
          person: person,
          submitted: true,
          embeddedDashboard: true
        });
      }
    }

    const currentUser = await getCurrentPerson(req);
    res.render('home', {
      title: 'Around the World',
      currentUser: currentUser,
      authMessage: getAuthMessage(req.query.error)
    });
  } catch (err) {
    next(err);
  }
});

app.get('/signup', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (currentUser) {
      return res.redirect('/account');
    }

    res.render('signup', {
      title: 'Sign up',
      today: getTodayDateString(),
      authMessage: getAuthMessage(req.query.error)
    });
  } catch (err) {
    next(err);
  }
});

app.get('/login', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (currentUser) {
      return res.redirect('/account');
    }

    res.render('login', {
      title: 'Log in',
      authMessage: getAuthMessage(req.query.error)
    });
  } catch (err) {
    next(err);
  }
});

app.post('/signup', async function (req, res, next) {
  try {
    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';
    const name = firstName + ' ' + lastName;
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const birthDateValue = typeof req.body.birthDate === 'string' ? req.body.birthDate : '';
    const birthDate = parseBirthDate(birthDateValue);
    const age = birthDate ? calculateAge(birthDate) : null;
    if (!firstName || firstName.length > 40 || !lastName || lastName.length > 40 ||
      name.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254 || !birthDate || age > 100 || !password || password.length > 200) {
      return res.redirect('/signup?error=signup-invalid');
    }

    const passwordHash = await hashPassword(password);
    const person = await prisma.person.create({
      data: {
        name: name,
        email: email,
        age: age,
        birthDate: birthDate,
        passwordHash: passwordHash
      },
      select: { id: true }
    });
    setSessionCookie(res, person.id);
    res.redirect('/account');
  } catch (err) {
    if (err.code === 'P2002') {
      return res.redirect('/signup?error=email-in-use');
    }
    next(err);
  }
});

app.post('/login', async function (req, res, next) {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const person = email
      ? await prisma.person.findUnique({
        where: { email: email },
        select: { id: true, passwordHash: true }
      })
      : null;
    const passwordMatches = person && person.passwordHash && password.length <= 200
      ? await verifyPassword(password, person.passwordHash)
      : false;

    if (!person || !passwordMatches) {
      return res.redirect('/login?error=login-invalid');
    }

    setSessionCookie(res, person.id);
    res.redirect('/account');
  } catch (err) {
    next(err);
  }
});

app.post('/logout', function (req, res) {
  clearSessionCookie(res);
  res.redirect('/');
});

app.get('/account', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (!currentUser) {
      return res.redirect('/login?error=login-required');
    }

    const person = await getAccountPerson(currentUser.id);
    if (!person) {
      clearSessionCookie(res);
      return res.redirect('/login?error=login-required');
    }

    res.set('Cache-Control', 'no-store');
    const countryCounts = await getCountryVisitStats();
    const visitedCodes = new Set(person.countries.map(entry => entry.country.code));
    const wantedCodes = new Set(person.wantedCountries.map(entry => entry.country.code));

    res.render('index', {
      title: 'Add Countries',
      countries: countryCounts.map(country => Object.assign({}, country, {
        isVisited: visitedCodes.has(country.code),
        isWanted: wantedCodes.has(country.code)
      })),
      ageOptions: AGE_OPTIONS,
      countryCountsJSON: JSON.stringify(countryCounts),
      countryTotal: countryCounts.length,
      person: person,
      currentUser: person,
      authenticated: true,
      editCountries: true,
      addCountriesPage: true,
      submitted: false,
      embeddedDashboard: true,
      accountNotice: req.query.updated === '1' ? 'Your countries have been updated.' : '',
      authMessage: getAuthMessage(req.query.error)
    });
  } catch (err) {
    next(err);
  }
});

app.get('/personal-dashboard', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (!currentUser) {
      return res.redirect('/login?error=login-required');
    }

    const person = await getAccountPerson(currentUser.id);
    if (!person) {
      clearSessionCookie(res);
      return res.redirect('/login?error=login-required');
    }

    const countryTotal = await prisma.country.count();
    res.set('Cache-Control', 'no-store');
    res.render('person-dashboard', {
      title: person.name + "'s Dashboard",
      person: person,
      countryTotal: countryTotal,
      authenticated: true,
      currentUser: person
    });
  } catch (err) {
    next(err);
  }
});

app.get('/account/settings', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (!currentUser) {
      return res.redirect('/login?error=login-required');
    }

    res.set('Cache-Control', 'no-store');
    res.render('account-settings', {
      title: 'Account Settings',
      currentUser: currentUser,
      person: currentUser,
      birthDateValue: currentUser.birthDate
        ? currentUser.birthDate.toISOString().slice(0, 10)
        : '',
      today: getTodayDateString(),
      authMessage: getAuthMessage(req.query.error),
      accountNotice: getAccountNotice(req.query.updated)
    });
  } catch (err) {
    next(err);
  }
});

app.post('/account/settings/profile', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (!currentUser) {
      return res.redirect('/login?error=login-required');
    }

    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const birthDateValue = typeof req.body.birthDate === 'string' ? req.body.birthDate : '';
    const birthDate = birthDateValue ? parseBirthDate(birthDateValue) : null;
    const age = birthDate ? calculateAge(birthDate) : null;
    if (!name || name.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254 || (birthDateValue && (!birthDate || age > 100))) {
      return res.redirect('/account/settings?error=account-invalid');
    }

    const profileData = { name: name, email: email };
    if (birthDate) {
      profileData.birthDate = birthDate;
      profileData.age = age;
    }
    await prisma.person.update({
      where: { id: currentUser.id },
      data: profileData
    });
    res.redirect('/account/settings?updated=profile');
  } catch (err) {
    if (err.code === 'P2002') {
      return res.redirect('/account/settings?error=email-in-use');
    }
    next(err);
  }
});

app.post('/account/settings/password', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (!currentUser) {
      return res.redirect('/login?error=login-required');
    }

    const currentPassword =
      typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
    const confirmPassword =
      typeof req.body.confirmPassword === 'string' ? req.body.confirmPassword : '';
    if (!currentPassword || currentPassword.length > 200 ||
      !newPassword || newPassword.length > 200 ||
      newPassword !== confirmPassword) {
      return res.redirect('/account/settings?error=password-invalid');
    }

    const person = await prisma.person.findUnique({
      where: { id: currentUser.id },
      select: { passwordHash: true }
    });
    if (!person || !(await verifyPassword(currentPassword, person.passwordHash))) {
      return res.redirect('/account/settings?error=current-password-invalid');
    }

    await prisma.person.update({
      where: { id: currentUser.id },
      data: { passwordHash: await hashPassword(newPassword) }
    });
    res.redirect('/account/settings?updated=password');
  } catch (err) {
    next(err);
  }
});

app.post('/countries', async function (req, res, next) {
  try {
    const currentUser = await getCurrentPerson(req);
    if (!currentUser) {
      return res.redirect('/login?error=login-required');
    }

    const visitedCodes = getSubmittedCodes(req.body.visitedCountryCodes);
    const wantedCodes = getSubmittedCodes(req.body.wantedCountryCodes);
    if (!visitedCodes || !wantedCodes) {
      return res.redirect('/account?error=profile-invalid');
    }

    const allCodes = [...new Set(visitedCodes.concat(wantedCodes))];
    const countries = allCodes.length
      ? await prisma.country.findMany({
        where: { code: { in: allCodes } },
        select: { id: true, code: true }
      })
      : [];
    if (countries.length !== allCodes.length) {
      return res.redirect('/account?error=profile-invalid');
    }

    const countryIdByCode = new Map(countries.map(country => [country.code, country.id]));
    await prisma.$transaction(async function (transaction) {
      await transaction.personCountry.deleteMany({ where: { personId: currentUser.id } });
      await transaction.personWantCountry.deleteMany({ where: { personId: currentUser.id } });
      if (visitedCodes.length) {
        await transaction.personCountry.createMany({
          data: visitedCodes.map(code => ({
            personId: currentUser.id,
            countryId: countryIdByCode.get(code)
          }))
        });
      }
      if (wantedCodes.length) {
        await transaction.personWantCountry.createMany({
          data: wantedCodes.map(code => ({
            personId: currentUser.id,
            countryId: countryIdByCode.get(code)
          }))
        });
      }
    });
    res.redirect('/account?updated=1');
  } catch (err) {
    next(err);
  }
});

app.post('/', async function (req, res, next) {
  try {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const ageValue = typeof req.body.age === 'string' ? req.body.age.trim() : '';
    const age = Number(ageValue);

    const submittedVisitedCodes = req.body.visitedCountryCodes;
    const submittedWantedCodes = req.body.wantedCountryCodes;
    const visitedCodes = submittedVisitedCodes === undefined
      ? []
      : Array.isArray(submittedVisitedCodes) ? submittedVisitedCodes : [submittedVisitedCodes];
    const wantedCodes = submittedWantedCodes === undefined
      ? []
      : Array.isArray(submittedWantedCodes) ? submittedWantedCodes : [submittedWantedCodes];

    if (!name || !ageValue || !Number.isInteger(age) || age < 0 || age > 100 ||
      visitedCodes.length + wantedCodes.length === 0 ||
      visitedCodes.concat(wantedCodes).some(code => typeof code !== 'string')) {
      return res.redirect('/');
    }

    const uniqueVisitedCodes = [...new Set(visitedCodes)];
    const uniqueWantedCodes = [...new Set(wantedCodes)];
    const uniqueCountryCodes = [...new Set(uniqueVisitedCodes.concat(uniqueWantedCodes))];
    const countries = await prisma.country.findMany({
      where: { code: { in: uniqueCountryCodes } },
      select: { id: true, code: true }
    });

    if (countries.length !== uniqueCountryCodes.length) {
      return res.redirect('/');
    }

    const countryIdByCode = new Map(countries.map(country => [country.code, country.id]));
    const dashboardToken = crypto.randomBytes(32).toString('hex');
    await prisma.person.create({
      data: {
        name: name,
        age: age,
        dashboardToken: dashboardToken,
        countries: {
          create: uniqueVisitedCodes.map(code => ({
            country: { connect: { id: countryIdByCode.get(code) } }
          }))
        },
        wantedCountries: {
          create: uniqueWantedCodes.map(code => ({
            country: { connect: { id: countryIdByCode.get(code) } }
          }))
        }
      }
    });

    res.redirect('/?person=' + encodeURIComponent(dashboardToken));
  } catch (err) {
    next(err);
  }
});


app.get('/dashboard/:dashboardToken', async function (req, res, next) {
  try {
    const person = await prisma.person.findUnique({
      where: { dashboardToken: req.params.dashboardToken },
      select: {
        name: true,
        age: true,
        birthDate: true,
        dashboardToken: true,
        countries: {
          select: {
            country: {
              select: {
                code: true,
                name: true,
                _count: { select: { people: true, wantedBy: true } }
              }
            }
          },
          orderBy: { country: { name: 'asc' } }
        },
        wantedCountries: {
          select: {
            country: {
              select: {
                code: true,
                name: true,
                _count: { select: { people: true, wantedBy: true } }
              }
            }
          },
          orderBy: { country: { name: 'asc' } }
        }
      }
    });

    if (!person) {
      return next(createError(404, 'Personal dashboard not found'));
    }
    person.age = getPersonAge(person);

    const countryTotal = await prisma.country.count();
    const currentUser = await getCurrentPerson(req);
    res.render('person-dashboard', {
      title: person.name + "'s Dashboard",
      person: person,
      countryTotal: countryTotal,
      currentUser: currentUser
    });
  } catch (err) {
    next(err);
  }
});

/* Dashboard: country visit counts */
app.get('/dashboard', async function (req, res, next) {
  try {
    const countryCounts = await getCountryVisitStats();
    const currentUser = await getCurrentPerson(req);

    res.render('dashboard', {
      title: 'Global Dashboard',
      countryCountsJSON: JSON.stringify(countryCounts),
      currentUser: currentUser
    });
  } catch (err) {
    next(err);
  }
});

// catch 404 and forward to error handler
app.use(function (req, res, next) {
  next(createError(404));
});

// error handler
app.use(function (err, req, res, next) {
  res.locals.message = err.message;
  res.locals.error = req.app.get('env') === 'development' ? err : {};
  res.status(err.status || 500);
  res.render('error');
});

app.listen(port, function () {
  console.log('Server running on http://localhost:' + port);
});
