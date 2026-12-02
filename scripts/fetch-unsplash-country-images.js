'use strict';

require('dotenv').config();

const fs = require('fs');
const https = require('https');
const path = require('path');
const countries = require('../prisma/countries');

const accessKey = process.env.UNSPLASH_ACCESS_KEY;
const appName = process.env.UNSPLASH_APP_NAME;
const manifestPath = path.join(__dirname, '..', 'public', 'country-images.json');
const maxRequestsPerRun = 48;

function readManifest() {
  if (!fs.existsSync(manifestPath)) {
    return { photos: {}, searchedCodes: [] };
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || !manifest.photos || typeof manifest.photos !== 'object' ||
      !Array.isArray(manifest.searchedCodes)) {
    throw new Error('The country image manifest has an invalid format.');
  }
  return manifest;
}

function saveManifest(manifest) {
  const temporaryPath = manifestPath + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify(manifest, null, 2) + '\n');
  fs.renameSync(temporaryPath, manifestPath);
}

function requestJson(requestUrl) {
  return new Promise(function (resolve, reject) {
    const url = new URL(requestUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'api.unsplash.com') {
      reject(new Error('Refusing to send an API request to an unexpected host.'));
      return;
    }

    const request = https.get(url, {
      headers: {
        Authorization: 'Client-ID ' + accessKey,
        'Accept-Version': 'v1'
      }
    }, function (response) {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', function (chunk) {
        body += chunk;
      });
      response.on('end', function () {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(
            'Unsplash returned HTTP ' + response.statusCode +
            ' (remaining requests: ' +
            (response.headers['x-ratelimit-remaining'] || 'unknown') +
            '). ' + body
          ));
          return;
        }

        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error('Unsplash returned invalid JSON: ' + error.message));
        }
      });
    });

    request.setTimeout(15000, function () {
      request.destroy(new Error('The Unsplash request timed out.'));
    });
    request.on('error', reject);
  });
}

function addAttributionParameters(urlValue) {
  const url = new URL(urlValue);
  if (url.protocol !== 'https:' || url.hostname !== 'unsplash.com') {
    throw new Error('Unsplash returned an unexpected attribution link.');
  }
  url.searchParams.set('utm_source', appName);
  url.searchParams.set('utm_medium', 'referral');
  return url.toString();
}

function makeSearchUrl(countryName) {
  const url = new URL('https://api.unsplash.com/search/photos');
  url.searchParams.set('query', countryName + ' scenic landscape');
  url.searchParams.set('orientation', 'landscape');
  url.searchParams.set('per_page', '1');
  return url.toString();
}

async function main() {
  if (!accessKey || !appName) {
    throw new Error(
      'Set UNSPLASH_ACCESS_KEY and UNSPLASH_APP_NAME in your .env file before running this script.'
    );
  }

  const manifest = readManifest();
  const searchedCodes = new Set(manifest.searchedCodes);
  const retryMisses = process.argv.includes('--retry-misses');
  if (retryMisses) {
    const photoCodes = new Set(Object.keys(manifest.photos));
    manifest.searchedCodes = manifest.searchedCodes.filter(function (code) {
      return photoCodes.has(code);
    });
    searchedCodes.clear();
    manifest.searchedCodes.forEach(code => searchedCodes.add(code));
  }

  const countriesToSearch = retryMisses
    ? countries.filter(country => !manifest.photos[country.code])
    : countries.filter(function (country) {
      return !manifest.photos[country.code] && !searchedCodes.has(country.code);
    });

  if (countriesToSearch.length === 0) {
    const missingPhotos = countries.filter(function (country) {
      return !manifest.photos[country.code];
    });
    if (missingPhotos.length) {
      console.log('All destinations have been searched. No photo result was found for: ' +
        missingPhotos.map(country => country.name).join(', ') +
        '. Run with --retry-misses to search those again.');
    } else {
      console.log('All destinations already have Unsplash photos.');
    }
    return;
  }

  let requestsUsed = 0;

  console.log(
    'Searching ' + countriesToSearch.length +
    ' remaining destination(s), using at most ' + maxRequestsPerRun +
    ' Unsplash API requests this run.'
  );

  for (const country of countriesToSearch) {
    if (requestsUsed + 2 > maxRequestsPerRun) {
      break;
    }

    const searchResult = await requestJson(makeSearchUrl(country.name));
    requestsUsed++;
    const photo = searchResult.results && searchResult.results[0];

    if (!photo) {
      searchedCodes.add(country.code);
      manifest.searchedCodes = Array.from(searchedCodes);
      saveManifest(manifest);
      console.log('No photo found for ' + country.name + '.');
      continue;
    }

    if (!photo.urls || !photo.urls.regular || !photo.links ||
        !photo.links.download_location || !photo.user ||
        !photo.user.name || !photo.user.links || !photo.user.links.html) {
      throw new Error('Unsplash returned incomplete photo details for ' + country.name + '.');
    }

    const imageUrl = new URL(photo.urls.regular);
    if (imageUrl.protocol !== 'https:' || imageUrl.hostname !== 'images.unsplash.com') {
      throw new Error('Unsplash returned an unexpected image host for ' + country.name + '.');
    }

    await requestJson(photo.links.download_location);
    requestsUsed++;
    manifest.photos[country.code] = {
      imageUrl: photo.urls.regular,
      photographerName: photo.user.name,
      photographerUrl: addAttributionParameters(photo.user.links.html),
      unsplashUrl: addAttributionParameters('https://unsplash.com/')
    };
    searchedCodes.add(country.code);
    manifest.searchedCodes = Array.from(searchedCodes);
    saveManifest(manifest);
    console.log('Saved Unsplash photo for ' + country.name + '.');
  }

  const completedCount = countries.filter(function (country) {
    return manifest.photos[country.code] || searchedCodes.has(country.code);
  }).length;
  console.log(
    'Saved progress for ' + completedCount + ' of ' + countries.length +
    ' destinations. API requests used this run: ' + requestsUsed +
    '. Run again after the hourly limit resets to continue.'
  );
}

main().catch(function (error) {
  console.error('Unable to fetch Unsplash country photos:', error.message);
  process.exitCode = 1;
});
