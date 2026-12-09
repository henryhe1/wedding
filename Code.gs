var HEADERS = [
  "Timestamp", "Guest ID", "First Name", "Last Name",
  "Email", "Attending", "# Guests", "Dietary", "Message", "Guest Type"
];

var RESEND_FROM_EMAIL = "rsvp@mail.henryhe.me";   // any name @ your verified subdomain
var RESEND_PROP_NAME  = "ResendAPI";              // the script property holding your key
var USE_RESEND        = true;                     // set false to go back to Gmail-only

// =====================================================================
// RSVP EMAIL SETTINGS  (NEW)
// =====================================================================
var SENDER_EMAIL  = "sabplushen@gmail.com";   // must be an active "Send mail as" alias of the script owner
var SENDER_NAME   = "Sabrina & Henry";
var REQUIRE_ALIAS = true;                     // true = never send from the wrong address; log the problem instead

var SITE_URL         = "https://wedding.henryhe.me";
var HEADER_IMAGE_URL = SITE_URL + "/images/email-header.jpg";   // upload email-header.jpg to the site's images folder
var ICS_URL          = SITE_URL + "/wedding.ics";
var MAPS_URL         = "https://www.google.com/maps/search/?api=1&query=The+Pearle+Hotel+%26+Spa+3+Elizabeth+St+Burlington+ON";
var GCAL_URL         = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=Sabrina+%26+Henry%27s+Wedding&dates=20270605T163000/20270606T000000&ctz=America/Toronto&location=The+Pearle+Hotel+%26+Spa%2C+3+Elizabeth+St%2C+Burlington%2C+ON+L7R+0G3&details=Guest+arrival+4%3A30+pm%2C+Ceremony+5%3A00+pm%2C+Cocktails+5%3A30+pm%2C+Dinner+7%3A00+pm.+Cocktail+attire.%0A%0ADetails%3A+https%3A%2F%2Fwedding.henryhe.me";

var SUBJECT_CONFIRMED = "RSVP confirmed \u00b7 Sabrina & Henry";
var SUBJECT_UPDATED   = "Your RSVP has been updated \u00b7 Sabrina & Henry";

var SERIF = "'Playfair Display',Georgia,'Times New Roman',serif";
var SANS  = "'Jost',Helvetica,Arial,sans-serif";

// =====================================================================
// RECEIVE AN RSVP
// =====================================================================
function doPost(e) {
  // CHANGED: lock so two near-simultaneous submissions can't interleave
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try {
    lock.waitLock(20000);
    haveLock = true;

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName("RSVPs");

    if (!sheet) {
      sheet = ss.insertSheet("RSVPs");
      sheet.appendRow(HEADERS);
      sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
      sheet.setFrozenRows(1);
    } else if (!sheet.getRange(1, 10).getValue()) {
      // existing sheet from the old version: add the new column header
      sheet.getRange(1, 10).setValue("Guest Type").setFontWeight("bold");
    }

    var data = JSON.parse(e.postData.contents);
    var now = new Date();
    var rows = [];

    // NEW: look up this guest's earlier submission BEFORE we append the new one
    var prior = getPriorSubmission(sheet, data.id);

    // Row for the person who opened the link
    rows.push([
      now,
      data.id        || "",
      data.firstName || "",
      data.lastName  || "",
      data.email     || "",
      data.attending || "",
      data.guests    || "",
      data.dietary   || "",
      data.message   || "",
      "Primary"
    ]);

    // One extra row per additional guest (only if the primary guest is attending)
    if (data.attending === "yes" && data.plusOnes && data.plusOnes.length) {
      data.plusOnes.forEach(function(p) {
        rows.push([
          now,
          data.id      || "",   // same Guest ID, so you can group the party
          p.firstName  || "",
          p.lastName   || "",
          p.email      || "",
          p.attending === "no" ? "no" : "yes",   // CHANGED: was hard-coded "yes"
          "",
          p.dietary    || "",
          "",
          "Plus-one"
        ]);
      });
    }

    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);

    // NEW: the RSVP is saved; now try the emails. A mail problem must never lose an RSVP.
    try {
      sendRsvpEmails(ss, data, prior);
    } catch (mailErr) {
      logMail(ss, data.id || "", "", "error", String(mailErr));
    }

    return jsonOut({ result: "success" });

  } catch(err) {
    return jsonOut({ result: "error", error: err.toString() });
  } finally {
    if (haveLock) lock.releaseLock();
  }
}

// =====================================================================
// GUEST LIST (read from the "Guests" tab)   -- unchanged
// =====================================================================
// Columns: A ID | B First | C Last | D Email | E Max Guests |
//          then 3 columns per extra guest (First, Last, Email), up to 5 extra guests |
//          then a "Link" column (filled by the script)
var GUEST_SLOTS = 5;
var LINK_BASE = "https://wedding.henryhe.me/?id=";

function doGet(e) {
  var id = e && e.parameter && e.parameter.id;
  if (!id) return jsonOut({ result: "ok", message: "RSVP endpoint live" });
  var guest = lookupGuest(String(id).trim());
  return jsonOut(guest ? { result: "success", guest: guest } : { result: "notfound" });
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function lookupGuest(id) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Guests");
  if (!sheet) return null;
  var rows = sheet.getDataRange().getValues();
  for (var r = 1; r < rows.length; r++) {
    var row = rows[r];
    if (String(row[0]).trim().toLowerCase() !== id.toLowerCase()) continue;

    var max = parseInt(row[4], 10) || 1;
    var additional = [];
    for (var i = 0; i < Math.min(max - 1, GUEST_SLOTS); i++) {
      var base = 5 + i * 3;
      additional.push({
        firstName: String(row[base]     || "").trim(),
        lastName:  String(row[base + 1] || "").trim(),
        email:     String(row[base + 2] || "").trim()
      });
    }
    return {
      firstName: String(row[1] || "").trim(),
      lastName:  String(row[2] || "").trim(),
      email:     String(row[3] || "").trim(),
      maxGuests: max,
      additionalGuests: additional
    };
  }
  return null;
}

// =====================================================================
// EMAIL LOGIC  (NEW)
// =====================================================================

// Finds the most recent earlier submission for this Guest ID (one submission = rows sharing a timestamp).
// Returns null if this is the first time, otherwise { attending: "yes"|"no", emails: [addresses that were confirmed] }.
function getPriorSubmission(sheet, id) {
  if (!id) return null;
  var last = sheet.getLastRow();
  if (last < 2) return null;

  var target = String(id).trim().toLowerCase();
  var vals = sheet.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var matches = [];
  var latest = 0;

  vals.forEach(function(r) {
    if (String(r[1]).trim().toLowerCase() !== target) return;
    var t = (r[0] instanceof Date) ? r[0].getTime() : 0;
    matches.push({ t: t, row: r });
    if (t > latest) latest = t;
  });
  if (!matches.length) return null;

  var attending = "";
  var emails = [];
  matches.forEach(function(m) {
    if (m.t !== latest) return;
    var r = m.row;
    var type = String(r[9] || "");
    var att = String(r[5] || "").toLowerCase();
    if (type === "Primary" || type === "") attending = att;
    if (att === "yes" && isValidEmail(r[4])) emails.push(String(r[4]).trim());
  });
  return { attending: attending, emails: dedupeEmails(emails) };
}

function sendRsvpEmails(ss, data, prior) {
  var id = data.id || "";
  var link = id ? LINK_BASE + id : SITE_URL;

  // ---- Attending: confirmation (or "updated" confirmation on a repeat submission) ----
  if (data.attending === "yes") {
    var party = buildParty(data, true);
    var groups = groupByEmail(party);
    if (!groups.length) {
      logMail(ss, id, "", "confirmation", "skipped: no valid email address");
      return;
    }
    var isUpdate = !!prior;
    groups.forEach(function(g) {
      var o = { greeting: g.first, party: party, message: data.message || "", isUpdate: isUpdate, link: link };
      sendOne(ss, id, g.email,
        isUpdate ? "updated confirmation" : "confirmation",
        isUpdate ? SUBJECT_UPDATED : SUBJECT_CONFIRMED,
        confirmationHtml(o), confirmationText(o));
    });
    return;
  }

  // ---- Declining: only email people who previously confirmed they were coming ----
  if (prior && prior.attending === "yes") {
    var everyone = buildParty(data, false);
    var emails = prior.emails.length ? prior.emails : dedupeEmails(everyone.map(function(p) { return p.email; }).filter(isValidEmail));
    if (!emails.length) {
      logMail(ss, id, "", "decline notice", "skipped: no valid email address");
      return;
    }
    emails.forEach(function(addr) {
      var o = { greeting: firstNameForEmail(everyone, addr) || data.firstName || "", party: everyone, link: link };
      sendOne(ss, id, addr, "decline notice", SUBJECT_UPDATED, declineHtml(o), declineText(o));
    });
    return;
  }

  // First-time decline: no email
  logMail(ss, id, "", "decline", "no email (first-time decline)");
}

// Primary guest first, then additional guests. onlyAttending=true drops unchecked guests.
function buildParty(data, onlyAttending) {
  var party = [{
    first: String(data.firstName || "").trim(),
    last: String(data.lastName || "").trim(),
    email: String(data.email || "").trim(),
    dietary: String(data.dietary || "").trim()
  }];
  (data.plusOnes || []).forEach(function(p) {
    var going = p.attending !== "no";
    var named = String(p.firstName || "").trim() || String(p.lastName || "").trim() || String(p.email || "").trim();
    if (onlyAttending ? !going : !named) return;
    party.push({
      first: String(p.firstName || "").trim(),
      last: String(p.lastName || "").trim(),
      email: String(p.email || "").trim(),
      dietary: String(p.dietary || "").trim()
    });
  });
  return party;
}

// One entry per unique address (case-insensitive). The first person using an address is who we greet.
// People sharing an address (e.g. a parent and child) therefore get ONE email between them.
function groupByEmail(party) {
  var seen = {};
  var groups = [];
  party.forEach(function(p) {
    if (!isValidEmail(p.email)) return;
    var key = p.email.trim().toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    groups.push({ email: p.email.trim(), first: p.first });
  });
  return groups;
}

function firstNameForEmail(party, email) {
  var key = String(email).toLowerCase();
  for (var i = 0; i < party.length; i++) {
    if (String(party[i].email).trim().toLowerCase() === key) return party[i].first;
  }
  return "";
}

function dedupeEmails(list) {
  var seen = {};
  var out = [];
  list.forEach(function(a) {
    var k = String(a).trim().toLowerCase();
    if (!k || seen[k]) return;
    seen[k] = true;
    out.push(String(a).trim());
  });
  return out;
}

function isValidEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim());
}

function personName(p) {
  var n = (String(p.first || "") + " " + String(p.last || "")).replace(/\s+/g, " ").trim();
  return n || "Guest";
}

// Sends one email via Resend (preferred), falling back to Gmail if Resend fails.
// Records the outcome on the "Mail log" tab.
function sendOne(ss, id, to, type, subject, html, text) {
  if (USE_RESEND) {
    var r = sendViaResend_(to, subject, html, text);
    if (r.ok) {
      logMail(ss, id, to, type, "sent via Resend" + (r.id ? " (" + r.id + ")" : ""));
      return;
    }
    logMail(ss, id, to, type, "Resend failed, trying Gmail: " + r.error);
  }
  sendViaGmail_(ss, id, to, type, subject, html, text);
}

function sendViaResend_(to, subject, html, text) {
  try {
    var key = PropertiesService.getScriptProperties().getProperty(RESEND_PROP_NAME);
    if (!key) return { ok: false, error: "script property '" + RESEND_PROP_NAME + "' not set" };

    var res = UrlFetchApp.fetch("https://api.resend.com/emails", {
      method: "post",
      contentType: "application/json",
      headers: { Authorization: "Bearer " + key },
      payload: JSON.stringify({
        from: SENDER_NAME + " <" + RESEND_FROM_EMAIL + ">",
        to: [to],
        reply_to: SENDER_EMAIL,
        subject: subject,
        html: html,
        text: text
      }),
      muteHttpExceptions: true
    });

    var code = res.getResponseCode();
    var body = res.getContentText();
    if (code >= 200 && code < 300) {
      var parsed = {};
      try { parsed = JSON.parse(body); } catch (e) {}
      return { ok: true, id: parsed.id || "" };
    }
    return { ok: false, error: "HTTP " + code + ": " + body.substring(0, 300) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// The previous Gmail logic, unchanged except for the new name.
function sendViaGmail_(ss, id, to, type, subject, html, text) {
  try {
    var opts = { htmlBody: html, name: SENDER_NAME, replyTo: SENDER_EMAIL };
    var ownAccount = Session.getEffectiveUser().getEmail().toLowerCase() === SENDER_EMAIL.toLowerCase();
    var aliasOk = ownAccount || GmailApp.getAliases().map(function(a) { return a.toLowerCase(); }).indexOf(SENDER_EMAIL.toLowerCase()) !== -1;

    if (aliasOk) {
      if (!ownAccount) opts.from = SENDER_EMAIL;
    } else if (REQUIRE_ALIAS) {
      logMail(ss, id, to, type, "NOT SENT: " + SENDER_EMAIL + " is not an active 'Send mail as' alias on the account that owns this script");
      return;
    }
    GmailApp.sendEmail(to, subject, text, opts);
    logMail(ss, id, to, type, "sent via Gmail");
  } catch (err) {
    logMail(ss, id, to, type, "ERROR: " + err);
  }
}

function logMail(ss, id, to, type, result) {
  var sh = ss.getSheetByName("Mail log");
  if (!sh) {
    sh = ss.insertSheet("Mail log");
    sh.appendRow(["Timestamp", "Guest ID", "To", "Type", "Result"]);
    sh.getRange(1, 1, 1, 5).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  sh.appendRow([new Date(), id, to, type, result]);
}

// =====================================================================
// EMAIL TEMPLATES  (NEW)
// =====================================================================
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function emailShell(preheader, inner) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">' +
    '<title>Sabrina &amp; Henry</title>' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@300;400&family=Jost:wght@200;300;400&display=swap" rel="stylesheet">' +
    '</head><body style="margin:0;padding:0;background-color:#0d0c0a;">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + esc(preheader) + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0d0c0a" style="background-color:#0d0c0a;"><tr><td align="center" style="padding:24px 12px;">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#141310" style="width:100%;max-width:600px;background-color:#141310;border:1px solid #2a2820;">' +
    inner +
    '</table>' +
    '<p style="margin:18px 0 0;font-family:' + SANS + ';font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#897e70;">June 5, 2027 &nbsp;&middot;&nbsp; Burlington, Ontario</p>' +
    '</td></tr></table></body></html>';
}

function bannerRow(text) {
  return '<tr><td align="center" bgcolor="#c8943a" style="background-color:#c8943a;padding:10px 16px;font-family:' + SANS + ';font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#0d0c0a;">' + esc(text) + '</td></tr>';
}

function heroRow() {
  return '<tr><td style="padding:0;line-height:0;font-size:0;">' +
    '<a href="' + esc(SITE_URL) + '"><img src="' + esc(HEADER_IMAGE_URL) + '" width="600" alt="Sabrina &amp; Henry" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></a>' +
    '</td></tr>';
}

function namesRow(eyebrow, withDateLine) {
  return '<tr><td align="center" style="padding:36px 32px 0;">' +
    (eyebrow ? '<p style="margin:0 0 14px;font-family:' + SANS + ';font-weight:300;font-size:11px;letter-spacing:4px;text-transform:uppercase;color:#c8943a;">' + esc(eyebrow) + '</p>' : '') +
    '<p style="margin:0;font-family:' + SERIF + ';font-weight:300;font-size:40px;line-height:1.05;color:#e8e0d0;">Sabrina <span style="color:#c8943a;font-size:24px;">&amp;</span> Henry</p>' +
    (withDateLine ? '<p style="margin:12px 0 0;font-family:' + SANS + ';font-weight:300;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#d5c5ae;">June 5, 2027 &nbsp;&middot;&nbsp; The Pearle Hotel &amp; Spa</p>' : '') +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:26px auto 0;"><tr><td width="40" height="1" bgcolor="#c48d3c" style="background-color:#c48d3c;font-size:0;line-height:0;height:1px;">&nbsp;</td></tr></table>' +
    '</td></tr>';
}

function thankYouRow(headline, bodyHtml) {
  return '<tr><td align="center" style="padding:28px 44px 4px;">' +
    '<p style="margin:0 0 12px;font-family:' + SERIF + ';font-weight:300;font-size:24px;line-height:1.3;color:#e8e0d0;">' + headline + '</p>' +
    '<p style="margin:0;font-family:' + SANS + ';font-weight:300;font-size:15px;line-height:1.8;color:#d5c5ae;">' + bodyHtml + '</p>' +
    '</td></tr>';
}

function sectionHeadingRow(text) {
  return '<tr><td style="padding:28px 44px 0;">' +
    '<p style="margin:0;padding-bottom:8px;border-bottom:1px solid #2a2820;font-family:' + SANS + ';font-weight:300;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#c8943a;">' + esc(text) + '</p>' +
    '</td></tr>';
}

function detailRows(rows) {
  var html = '<tr><td style="padding:6px 44px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">';
  rows.forEach(function(r) {
    html += '<tr>' +
      '<td valign="top" width="38%" style="padding:8px 0;font-family:' + SANS + ';font-weight:300;font-size:14px;line-height:1.7;color:#897e70;">' + r[0] + '</td>' +
      '<td valign="top" style="padding:8px 0;font-family:' + SANS + ';font-weight:300;font-size:14px;line-height:1.7;color:#e8e0d0;">' + r[1] + '</td>' +
      '</tr>';
  });
  return html + '</table></td></tr>';
}

function linkButton(label, href, solid) {
  var bg = solid ? '#c8943a' : 'transparent';
  var color = solid ? '#0d0c0a' : '#c8943a';
  return '<a href="' + esc(href) + '" target="_blank" style="display:inline-block;margin:4px;padding:13px 16px;border:1px solid #c8943a;background-color:' + bg + ';font-family:' + SANS + ';font-size:11px;font-weight:400;letter-spacing:2px;text-transform:uppercase;color:' + color + ';text-decoration:none;">' + esc(label) + '</a>';
}

function buttonsRow(buttonsHtml) {
  return '<tr><td align="center" style="padding:24px 36px 0;">' + buttonsHtml + '</td></tr>';
}

function noteRow(html) {
  return '<tr><td align="center" style="padding:24px 44px 0;font-family:' + SANS + ';font-weight:300;font-size:13px;line-height:1.8;color:#d5c5ae;">' + html + '</td></tr>';
}

function footerRow() {
  return '<tr><td align="center" style="padding:28px 32px 36px;font-family:' + SANS + ';font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#897e70;">' +
    '<a href="' + esc(SITE_URL) + '" style="color:#897e70;text-decoration:none;">wedding.henryhe.me</a></td></tr>';
}

function contactLine() {
  return 'Questions? Email <a href="mailto:' + SENDER_EMAIL + '" style="color:#c8943a;text-decoration:none;">' + SENDER_EMAIL + '</a>.';
}

// ---- Confirmation (first-time and "updated") ----
function confirmationHtml(o) {
  var party = o.party;
  var names = party.map(function(p) { return esc(personName(p)); }).join('<br>');
  var diet = party.filter(function(p) { return p.dietary; })
    .map(function(p) { return esc(p.first || personName(p)) + ': ' + esc(p.dietary); }).join('<br>');

  var rows = [
    ['Attending', 'Joyfully accept'],
    ['Party of ' + party.length, names]
  ];
  if (diet) rows.push(['Dietary', diet]);
  if (o.message) rows.push(['Comments', esc(o.message).replace(/\r?\n/g, '<br>')]);

  var greeting = o.greeting ? 'Thank you for your response, ' + esc(o.greeting) + '.' : 'Thank you for your response.';
  var intro = (o.isUpdate ? 'We\u2019ve updated your RSVP. ' : '') +
    'Keep this email for reference. It includes important information about this event.';

  var inner =
    (o.isUpdate ? bannerRow('Updated RSVP \u00b7 replaces your earlier confirmation') : '') +
    heroRow() +
    namesRow(o.isUpdate ? '' : 'RSVP confirmed', true) +
    thankYouRow(greeting, intro) +
    sectionHeadingRow(o.isUpdate ? 'Your updated response' : 'Your response') +
    detailRows(rows) +
    buttonsRow(linkButton('Google Calendar', GCAL_URL, false) + linkButton('Apple / Outlook', ICS_URL, false) + linkButton('Directions', MAPS_URL, false)) +
    noteRow('Need to change something? Use your <a href="' + esc(o.link) + '" style="color:#c8943a;text-decoration:none;">personal RSVP link</a> again, or email <a href="mailto:' + SENDER_EMAIL + '" style="color:#c8943a;text-decoration:none;">' + SENDER_EMAIL + '</a>.') +
    footerRow();

  return emailShell('Your RSVP for Sabrina & Henry\u2019s wedding on June 5, 2027 is confirmed.', inner);
}

function confirmationText(o) {
  var lines = [];
  lines.push(o.greeting ? 'Thank you for your response, ' + o.greeting + '.' : 'Thank you for your response.');
  lines.push((o.isUpdate ? 'We\'ve updated your RSVP (this replaces your earlier confirmation). ' : '') +
    'Keep this email for reference. It includes important information about this event.');
  lines.push('');
  lines.push('YOUR ' + (o.isUpdate ? 'UPDATED ' : '') + 'RESPONSE');
  lines.push('Attending: Joyfully accept');
  lines.push('Party of ' + o.party.length + ': ' + o.party.map(personName).join(', '));
  o.party.forEach(function(p) { if (p.dietary) lines.push('Dietary (' + (p.first || personName(p)) + '): ' + p.dietary); });
  if (o.message) lines.push('Comments: ' + o.message);
  lines.push('');
  lines.push('Website: ' + SITE_URL);
  lines.push('Add to calendar (Apple / Outlook): ' + ICS_URL);
  lines.push('Add to calendar (Google): ' + GCAL_URL);
  lines.push('Directions: ' + MAPS_URL);
  lines.push('Change your response: ' + o.link);
  lines.push('Questions? ' + SENDER_EMAIL);
  return lines.join('\n');
}

// ---- Changed from yes to no ----
function declineHtml(o) {
  var names = o.party.map(function(p) { return esc(personName(p)); }).join(', ');
  var greeting = o.greeting ? 'Thank you for letting us know, ' + esc(o.greeting) + '.' : 'Thank you for letting us know.';

  var inner =
    heroRow() +
    namesRow('RSVP updated', false) +
    thankYouRow(greeting, 'We\u2019ve updated your RSVP to <span style="color:#e8e0d0;">regretfully declined</span>. We\u2019ll miss celebrating with you.') +
    detailRows([
      ['Your response', 'Regretfully decline'],
      ['Guests', names]
    ]) +
    noteRow('If your plans change, you can update your response using your personal RSVP link.') +
    buttonsRow(linkButton('Update my RSVP', o.link, true)) +
    noteRow(contactLine()) +
    footerRow();

  return emailShell('We\u2019ve updated your RSVP for Sabrina & Henry\u2019s wedding.', inner);
}

function declineText(o) {
  return [
    o.greeting ? 'Thank you for letting us know, ' + o.greeting + '.' : 'Thank you for letting us know.',
    'We\'ve updated your RSVP to regretfully declined. We\'ll miss celebrating with you.',
    '',
    'Your response: Regretfully decline',
    'Guests: ' + o.party.map(personName).join(', '),
    '',
    'If your plans change, you can update your response using your personal RSVP link:',
    o.link,
    '',
    'Questions? ' + SENDER_EMAIL
  ].join('\n');
}

// =====================================================================
// TESTING HELPERS  (NEW) -- run these from the Apps Script editor (Run menu)
// =====================================================================
// Shows which "Send mail as" addresses the script account can use. Look for sabplushen@gmail.com in the log.
function checkSenderAlias() {
  Logger.log("Script account: " + Session.getEffectiveUser().getEmail());
  Logger.log("Aliases: " + JSON.stringify(GmailApp.getAliases()));
  Logger.log("Daily mail quota remaining: " + MailApp.getRemainingDailyQuota());
}

// Sends one of each email type (confirmation, updated, decline notice) to the script account's own inbox.
// Does not touch the RSVPs sheet. Also the easiest way to authorise Gmail access the first time.
function sendTestEmails() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var me = Session.getEffectiveUser().getEmail();
  var link = LINK_BASE + "test1";
  var party = [
    { first: "Jane", last: "Doe", email: me, dietary: "vegetarian" },
    { first: "John", last: "Doe", email: me, dietary: "" },
    { first: "Emma", last: "Doe", email: "", dietary: "nut allergy" }
  ];
  var base = { greeting: "Jane", party: party, message: "Can't wait!", link: link };

  sendOne(ss, "test1", me, "TEST confirmation", "[TEST] " + SUBJECT_CONFIRMED,
    confirmationHtml({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: false }),
    confirmationText({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: false }));

  sendOne(ss, "test1", me, "TEST updated confirmation", "[TEST] " + SUBJECT_UPDATED,
    confirmationHtml({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: true }),
    confirmationText({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: true }));

  sendOne(ss, "test1", me, "TEST decline notice", "[TEST] " + SUBJECT_UPDATED,
    declineHtml({ greeting: "Jane", party: party, link: link }),
    declineText({ greeting: "Jane", party: party, link: link }));
}

// =====================================================================
// SHEET HELPERS: menu "Wedding" > "Fill missing IDs & links"   -- unchanged
// =====================================================================
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Wedding")
    .addItem("Fill missing IDs & links", "fillMissingIdsAndLinks")
    .addToUi();
}

function fillMissingIdsAndLinks() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Guests");
  if (!sheet) return;
  var linkCol = 5 + GUEST_SLOTS * 3 + 1;           // "Link" column
  var last = sheet.getLastRow();
  if (last < 2) return;

  var data = sheet.getRange(2, 1, last - 1, linkCol).getValues();
  var used = {};
  data.forEach(function(r) { if (r[0]) used[String(r[0]).trim().toLowerCase()] = true; });

  var chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  function newId() {
    var id;
    do {
      id = "";
      for (var i = 0; i < 5; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
    } while (used[id] || !/[a-z]/.test(id));        // always include a letter so Sheets never reads it as a number
    used[id] = true;
    return id;
  }

  for (var i = 0; i < data.length; i++) {
    var hasName = data[i][1] || data[i][2];
    if (!data[i][0] && hasName) data[i][0] = newId();
    data[i][linkCol - 1] = data[i][0] ? LINK_BASE + data[i][0] : "";
  }
  sheet.getRange(2, 1, data.length, 1).setNumberFormat("@").setValues(data.map(function(r) { return [r[0]]; }));
  sheet.getRange(2, linkCol, data.length, 1).setValues(data.map(function(r) { return [r[linkCol - 1]]; }));
}

// =====================================================================
// DELIVERABILITY TEST: no links, no images, no buttons
// =====================================================================
var TEST_RECIPIENT = "medvitalscanada@gmail.com";   // the friend whose spam folder caught it

// forrestyihanlin@hotmail.com
//bigpenguinsax@gmail.com

function testPlain() { sendNoLinksTest_(false); }   // run this first
function testStyledNoLinks() { sendNoLinksTest_(true); }   // run this second

function sendNoLinksTest_(styled) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var party = [
    { first: "Test", last: "Guest", dietary: "" }
  ];
  var greeting = "Thank you for your response, Test.";
  var intro = "Keep this email for reference. We are so happy you can celebrate with us on June 5, 2027 at The Pearle Hotel in Burlington. Guests arrive at 4:30 pm and the ceremony begins at 5:00 pm.";
  var type = styled ? "TEST styled no links" : "TEST plain no links";

  // Plain text only: no URLs and no email addresses, since mail clients auto-link both
  var text = [
    greeting,
    intro,
    "",
    "YOUR RESPONSE",
    "Attending: Joyfully accept",
    "Party of 1: Test Guest",
    "",
    "If you need to change anything, just reply to this email."
  ].join("\n");

  var opts = { name: SENDER_NAME };
  if (styled) {
    var inner =
      namesRow("RSVP confirmed", true) +
      thankYouRow(greeting, intro) +
      sectionHeadingRow("Your response") +
      detailRows([["Attending", "Joyfully accept"], ["Party of 1", "Test Guest"]]) +
      noteRow("If you need to change anything, just reply to this email.");
    var html = emailShell("Your RSVP is confirmed.", inner).replace(/<link[^>]*>/, "");
    // The shell's footer is not used here, so the HTML contains no <a> tags or <img> tags
    opts.htmlBody = html;
  }

  try {
    GmailApp.sendEmail(TEST_RECIPIENT, "[TEST] RSVP confirmed \u00b7 Sabrina & Henry", text, opts);
    logMail(ss, "test", TEST_RECIPIENT, type, "sent");
  } catch (err) {
    logMail(ss, "test", TEST_RECIPIENT, type, "ERROR: " + err);
  }
}

function testResend() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var to = "forrestl@spotify.com";
  var party = [{ first: "Test", last: "Guest", email: to, dietary: "" }];
  var o = { greeting: "Test", party: party, message: "", isUpdate: false, link: LINK_BASE + "test1" };

  var r = sendViaResend_(to, "[TEST] " + SUBJECT_CONFIRMED, confirmationHtml(o), confirmationText(o));
  logMail(ss, "test", to, "TEST Resend", r.ok ? "sent via Resend (" + r.id + ")" : "FAILED: " + r.error);
  Logger.log(JSON.stringify(r));
}
var HEADERS = [
  "Timestamp", "Guest ID", "First Name", "Last Name",
  "Email", "Attending", "# Guests", "Dietary", "Message", "Guest Type"
];

var RESEND_FROM_EMAIL = "rsvp@mail.henryhe.me";   // any name @ your verified subdomain
var RESEND_PROP_NAME  = "ResendAPI";              // the script property holding your key
var USE_RESEND        = true;                     // set false to go back to Gmail-only

// =====================================================================
// RSVP EMAIL SETTINGS  (NEW)
// =====================================================================
var SENDER_EMAIL  = "sabplushen@gmail.com";   // must be an active "Send mail as" alias of the script owner
var SENDER_NAME   = "Sabrina & Henry";
var REQUIRE_ALIAS = true;                     // true = never send from the wrong address; log the problem instead

var SITE_URL         = "https://wedding.henryhe.me";
var HEADER_IMAGE_URL = SITE_URL + "/images/email-header.jpg";   // upload email-header.jpg to the site's images folder
var ICS_URL          = SITE_URL + "/wedding.ics";
var MAPS_URL         = "https://www.google.com/maps/search/?api=1&query=The+Pearle+Hotel+%26+Spa+3+Elizabeth+St+Burlington+ON";
var GCAL_URL         = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=Sabrina+%26+Henry%27s+Wedding&dates=20270605T163000/20270606T000000&ctz=America/Toronto&location=The+Pearle+Hotel+%26+Spa%2C+3+Elizabeth+St%2C+Burlington%2C+ON+L7R+0G3&details=Guest+arrival+4%3A30+pm%2C+Ceremony+5%3A00+pm%2C+Cocktails+5%3A30+pm%2C+Dinner+7%3A00+pm.+Cocktail+attire.%0A%0ADetails%3A+https%3A%2F%2Fwedding.henryhe.me";

var SUBJECT_CONFIRMED = "RSVP confirmed \u00b7 Sabrina & Henry";
var SUBJECT_UPDATED   = "Your RSVP has been updated \u00b7 Sabrina & Henry";

var SERIF = "'Playfair Display',Georgia,'Times New Roman',serif";
var SANS  = "'Jost',Helvetica,Arial,sans-serif";

// =====================================================================
// RECEIVE AN RSVP
// =====================================================================
function doPost(e) {
  // CHANGED: lock so two near-simultaneous submissions can't interleave
  var lock = LockService.getScriptLock();
  var haveLock = false;
  try {
    lock.waitLock(20000);
    haveLock = true;

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName("RSVPs");

    if (!sheet) {
      sheet = ss.insertSheet("RSVPs");
      sheet.appendRow(HEADERS);
      sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
      sheet.setFrozenRows(1);
    } else if (!sheet.getRange(1, 10).getValue()) {
      // existing sheet from the old version: add the new column header
      sheet.getRange(1, 10).setValue("Guest Type").setFontWeight("bold");
    }

    var data = JSON.parse(e.postData.contents);
    var now = new Date();
    var rows = [];

    // NEW: look up this guest's earlier submission BEFORE we append the new one
    var prior = getPriorSubmission(sheet, data.id);

    // Row for the person who opened the link
    rows.push([
      now,
      data.id        || "",
      data.firstName || "",
      data.lastName  || "",
      data.email     || "",
      data.attending || "",
      data.guests    || "",
      data.dietary   || "",
      data.message   || "",
      "Primary"
    ]);

    // One extra row per additional guest (only if the primary guest is attending)
    if (data.attending === "yes" && data.plusOnes && data.plusOnes.length) {
      data.plusOnes.forEach(function(p) {
        rows.push([
          now,
          data.id      || "",   // same Guest ID, so you can group the party
          p.firstName  || "",
          p.lastName   || "",
          p.email      || "",
          p.attending === "no" ? "no" : "yes",   // CHANGED: was hard-coded "yes"
          "",
          p.dietary    || "",
          "",
          "Plus-one"
        ]);
      });
    }

    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);

    // NEW: the RSVP is saved; now try the emails. A mail problem must never lose an RSVP.
    try {
      sendRsvpEmails(ss, data, prior);
    } catch (mailErr) {
      logMail(ss, data.id || "", "", "error", String(mailErr));
    }

    return jsonOut({ result: "success" });

  } catch(err) {
    return jsonOut({ result: "error", error: err.toString() });
  } finally {
    if (haveLock) lock.releaseLock();
  }
}

// =====================================================================
// GUEST LIST (read from the "Guests" tab)   -- unchanged
// =====================================================================
// Columns: A ID | B First | C Last | D Email | E Max Guests |
//          then 3 columns per extra guest (First, Last, Email), up to 5 extra guests |
//          then a "Link" column (filled by the script)
var GUEST_SLOTS = 5;
var LINK_BASE = "https://wedding.henryhe.me/?id=";

function doGet(e) {
  var id = e && e.parameter && e.parameter.id;
  if (!id) return jsonOut({ result: "ok", message: "RSVP endpoint live" });
  var guest = lookupGuest(String(id).trim());
  return jsonOut(guest ? { result: "success", guest: guest } : { result: "notfound" });
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function lookupGuest(id) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Guests");
  if (!sheet) return null;
  var rows = sheet.getDataRange().getValues();
  for (var r = 1; r < rows.length; r++) {
    var row = rows[r];
    if (String(row[0]).trim().toLowerCase() !== id.toLowerCase()) continue;

    var max = parseInt(row[4], 10) || 1;
    var additional = [];
    for (var i = 0; i < Math.min(max - 1, GUEST_SLOTS); i++) {
      var base = 5 + i * 3;
      additional.push({
        firstName: String(row[base]     || "").trim(),
        lastName:  String(row[base + 1] || "").trim(),
        email:     String(row[base + 2] || "").trim()
      });
    }
    return {
      firstName: String(row[1] || "").trim(),
      lastName:  String(row[2] || "").trim(),
      email:     String(row[3] || "").trim(),
      maxGuests: max,
      additionalGuests: additional
    };
  }
  return null;
}

// =====================================================================
// EMAIL LOGIC  (NEW)
// =====================================================================

// Finds the most recent earlier submission for this Guest ID (one submission = rows sharing a timestamp).
// Returns null if this is the first time, otherwise { attending: "yes"|"no", emails: [addresses that were confirmed] }.
function getPriorSubmission(sheet, id) {
  if (!id) return null;
  var last = sheet.getLastRow();
  if (last < 2) return null;

  var target = String(id).trim().toLowerCase();
  var vals = sheet.getRange(2, 1, last - 1, HEADERS.length).getValues();
  var matches = [];
  var latest = 0;

  vals.forEach(function(r) {
    if (String(r[1]).trim().toLowerCase() !== target) return;
    var t = (r[0] instanceof Date) ? r[0].getTime() : 0;
    matches.push({ t: t, row: r });
    if (t > latest) latest = t;
  });
  if (!matches.length) return null;

  var attending = "";
  var emails = [];
  matches.forEach(function(m) {
    if (m.t !== latest) return;
    var r = m.row;
    var type = String(r[9] || "");
    var att = String(r[5] || "").toLowerCase();
    if (type === "Primary" || type === "") attending = att;
    if (att === "yes" && isValidEmail(r[4])) emails.push(String(r[4]).trim());
  });
  return { attending: attending, emails: dedupeEmails(emails) };
}

function sendRsvpEmails(ss, data, prior) {
  var id = data.id || "";
  var link = id ? LINK_BASE + id : SITE_URL;

  // ---- Attending: confirmation (or "updated" confirmation on a repeat submission) ----
  if (data.attending === "yes") {
    var party = buildParty(data, true);
    var groups = groupByEmail(party);
    if (!groups.length) {
      logMail(ss, id, "", "confirmation", "skipped: no valid email address");
      return;
    }
    var isUpdate = !!prior;
    groups.forEach(function(g) {
      var o = { greeting: g.first, party: party, message: data.message || "", isUpdate: isUpdate, link: link };
      sendOne(ss, id, g.email,
        isUpdate ? "updated confirmation" : "confirmation",
        isUpdate ? SUBJECT_UPDATED : SUBJECT_CONFIRMED,
        confirmationHtml(o), confirmationText(o));
    });
    return;
  }

  // ---- Declining: only email people who previously confirmed they were coming ----
  if (prior && prior.attending === "yes") {
    var everyone = buildParty(data, false);
    var emails = prior.emails.length ? prior.emails : dedupeEmails(everyone.map(function(p) { return p.email; }).filter(isValidEmail));
    if (!emails.length) {
      logMail(ss, id, "", "decline notice", "skipped: no valid email address");
      return;
    }
    emails.forEach(function(addr) {
      var o = { greeting: firstNameForEmail(everyone, addr) || data.firstName || "", party: everyone, link: link };
      sendOne(ss, id, addr, "decline notice", SUBJECT_UPDATED, declineHtml(o), declineText(o));
    });
    return;
  }

  // First-time decline: no email
  logMail(ss, id, "", "decline", "no email (first-time decline)");
}

// Primary guest first, then additional guests. onlyAttending=true drops unchecked guests.
function buildParty(data, onlyAttending) {
  var party = [{
    first: String(data.firstName || "").trim(),
    last: String(data.lastName || "").trim(),
    email: String(data.email || "").trim(),
    dietary: String(data.dietary || "").trim()
  }];
  (data.plusOnes || []).forEach(function(p) {
    var going = p.attending !== "no";
    var named = String(p.firstName || "").trim() || String(p.lastName || "").trim() || String(p.email || "").trim();
    if (onlyAttending ? !going : !named) return;
    party.push({
      first: String(p.firstName || "").trim(),
      last: String(p.lastName || "").trim(),
      email: String(p.email || "").trim(),
      dietary: String(p.dietary || "").trim()
    });
  });
  return party;
}

// One entry per unique address (case-insensitive). The first person using an address is who we greet.
// People sharing an address (e.g. a parent and child) therefore get ONE email between them.
function groupByEmail(party) {
  var seen = {};
  var groups = [];
  party.forEach(function(p) {
    if (!isValidEmail(p.email)) return;
    var key = p.email.trim().toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    groups.push({ email: p.email.trim(), first: p.first });
  });
  return groups;
}

function firstNameForEmail(party, email) {
  var key = String(email).toLowerCase();
  for (var i = 0; i < party.length; i++) {
    if (String(party[i].email).trim().toLowerCase() === key) return party[i].first;
  }
  return "";
}

function dedupeEmails(list) {
  var seen = {};
  var out = [];
  list.forEach(function(a) {
    var k = String(a).trim().toLowerCase();
    if (!k || seen[k]) return;
    seen[k] = true;
    out.push(String(a).trim());
  });
  return out;
}

function isValidEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim());
}

function personName(p) {
  var n = (String(p.first || "") + " " + String(p.last || "")).replace(/\s+/g, " ").trim();
  return n || "Guest";
}

// Sends one email via Resend (preferred), falling back to Gmail if Resend fails.
// Records the outcome on the "Mail log" tab.
function sendOne(ss, id, to, type, subject, html, text) {
  if (USE_RESEND) {
    var r = sendViaResend_(to, subject, html, text);
    if (r.ok) {
      logMail(ss, id, to, type, "sent via Resend" + (r.id ? " (" + r.id + ")" : ""));
      return;
    }
    logMail(ss, id, to, type, "Resend failed, trying Gmail: " + r.error);
  }
  sendViaGmail_(ss, id, to, type, subject, html, text);
}

function sendViaResend_(to, subject, html, text) {
  try {
    var key = PropertiesService.getScriptProperties().getProperty(RESEND_PROP_NAME);
    if (!key) return { ok: false, error: "script property '" + RESEND_PROP_NAME + "' not set" };

    var res = UrlFetchApp.fetch("https://api.resend.com/emails", {
      method: "post",
      contentType: "application/json",
      headers: { Authorization: "Bearer " + key },
      payload: JSON.stringify({
        from: SENDER_NAME + " <" + RESEND_FROM_EMAIL + ">",
        to: [to],
        reply_to: SENDER_EMAIL,
        subject: subject,
        html: html,
        text: text
      }),
      muteHttpExceptions: true
    });

    var code = res.getResponseCode();
    var body = res.getContentText();
    if (code >= 200 && code < 300) {
      var parsed = {};
      try { parsed = JSON.parse(body); } catch (e) {}
      return { ok: true, id: parsed.id || "" };
    }
    return { ok: false, error: "HTTP " + code + ": " + body.substring(0, 300) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// The previous Gmail logic, unchanged except for the new name.
function sendViaGmail_(ss, id, to, type, subject, html, text) {
  try {
    var opts = { htmlBody: html, name: SENDER_NAME, replyTo: SENDER_EMAIL };
    var ownAccount = Session.getEffectiveUser().getEmail().toLowerCase() === SENDER_EMAIL.toLowerCase();
    var aliasOk = ownAccount || GmailApp.getAliases().map(function(a) { return a.toLowerCase(); }).indexOf(SENDER_EMAIL.toLowerCase()) !== -1;

    if (aliasOk) {
      if (!ownAccount) opts.from = SENDER_EMAIL;
    } else if (REQUIRE_ALIAS) {
      logMail(ss, id, to, type, "NOT SENT: " + SENDER_EMAIL + " is not an active 'Send mail as' alias on the account that owns this script");
      return;
    }
    GmailApp.sendEmail(to, subject, text, opts);
    logMail(ss, id, to, type, "sent via Gmail");
  } catch (err) {
    logMail(ss, id, to, type, "ERROR: " + err);
  }
}

function logMail(ss, id, to, type, result) {
  var sh = ss.getSheetByName("Mail log");
  if (!sh) {
    sh = ss.insertSheet("Mail log");
    sh.appendRow(["Timestamp", "Guest ID", "To", "Type", "Result"]);
    sh.getRange(1, 1, 1, 5).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  sh.appendRow([new Date(), id, to, type, result]);
}

// =====================================================================
// EMAIL TEMPLATES  (NEW)
// =====================================================================
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function emailShell(preheader, inner) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">' +
    '<title>Sabrina &amp; Henry</title>' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@300;400&family=Jost:wght@200;300;400&display=swap" rel="stylesheet">' +
    '</head><body style="margin:0;padding:0;background-color:#0d0c0a;">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + esc(preheader) + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0d0c0a" style="background-color:#0d0c0a;"><tr><td align="center" style="padding:24px 12px;">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="#141310" style="width:100%;max-width:600px;background-color:#141310;border:1px solid #2a2820;">' +
    inner +
    '</table>' +
    '<p style="margin:18px 0 0;font-family:' + SANS + ';font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#897e70;">June 5, 2027 &nbsp;&middot;&nbsp; Burlington, Ontario</p>' +
    '</td></tr></table></body></html>';
}

function bannerRow(text) {
  return '<tr><td align="center" bgcolor="#c8943a" style="background-color:#c8943a;padding:10px 16px;font-family:' + SANS + ';font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#0d0c0a;">' + esc(text) + '</td></tr>';
}

function heroRow() {
  return '<tr><td style="padding:0;line-height:0;font-size:0;">' +
    '<a href="' + esc(SITE_URL) + '"><img src="' + esc(HEADER_IMAGE_URL) + '" width="600" alt="Sabrina &amp; Henry" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></a>' +
    '</td></tr>';
}

function namesRow(eyebrow, withDateLine) {
  return '<tr><td align="center" style="padding:36px 32px 0;">' +
    (eyebrow ? '<p style="margin:0 0 14px;font-family:' + SANS + ';font-weight:300;font-size:11px;letter-spacing:4px;text-transform:uppercase;color:#c8943a;">' + esc(eyebrow) + '</p>' : '') +
    '<p style="margin:0;font-family:' + SERIF + ';font-weight:300;font-size:40px;line-height:1.05;color:#e8e0d0;">Sabrina <span style="color:#c8943a;font-size:24px;">&amp;</span> Henry</p>' +
    (withDateLine ? '<p style="margin:12px 0 0;font-family:' + SANS + ';font-weight:300;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#d5c5ae;">June 5, 2027 &nbsp;&middot;&nbsp; The Pearle Hotel &amp; Spa</p>' : '') +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:26px auto 0;"><tr><td width="40" height="1" bgcolor="#c48d3c" style="background-color:#c48d3c;font-size:0;line-height:0;height:1px;">&nbsp;</td></tr></table>' +
    '</td></tr>';
}

function thankYouRow(headline, bodyHtml) {
  return '<tr><td align="center" style="padding:28px 44px 4px;">' +
    '<p style="margin:0 0 12px;font-family:' + SERIF + ';font-weight:300;font-size:24px;line-height:1.3;color:#e8e0d0;">' + headline + '</p>' +
    '<p style="margin:0;font-family:' + SANS + ';font-weight:300;font-size:15px;line-height:1.8;color:#d5c5ae;">' + bodyHtml + '</p>' +
    '</td></tr>';
}

function sectionHeadingRow(text) {
  return '<tr><td style="padding:28px 44px 0;">' +
    '<p style="margin:0;padding-bottom:8px;border-bottom:1px solid #2a2820;font-family:' + SANS + ';font-weight:300;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#c8943a;">' + esc(text) + '</p>' +
    '</td></tr>';
}

function detailRows(rows) {
  var html = '<tr><td style="padding:6px 44px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">';
  rows.forEach(function(r) {
    html += '<tr>' +
      '<td valign="top" width="38%" style="padding:8px 0;font-family:' + SANS + ';font-weight:300;font-size:14px;line-height:1.7;color:#897e70;">' + r[0] + '</td>' +
      '<td valign="top" style="padding:8px 0;font-family:' + SANS + ';font-weight:300;font-size:14px;line-height:1.7;color:#e8e0d0;">' + r[1] + '</td>' +
      '</tr>';
  });
  return html + '</table></td></tr>';
}

function linkButton(label, href, solid) {
  var bg = solid ? '#c8943a' : 'transparent';
  var color = solid ? '#0d0c0a' : '#c8943a';
  return '<a href="' + esc(href) + '" target="_blank" style="display:inline-block;margin:4px;padding:13px 16px;border:1px solid #c8943a;background-color:' + bg + ';font-family:' + SANS + ';font-size:11px;font-weight:400;letter-spacing:2px;text-transform:uppercase;color:' + color + ';text-decoration:none;">' + esc(label) + '</a>';
}

function buttonsRow(buttonsHtml) {
  return '<tr><td align="center" style="padding:24px 36px 0;">' + buttonsHtml + '</td></tr>';
}

function noteRow(html) {
  return '<tr><td align="center" style="padding:24px 44px 0;font-family:' + SANS + ';font-weight:300;font-size:13px;line-height:1.8;color:#d5c5ae;">' + html + '</td></tr>';
}

function footerRow() {
  return '<tr><td align="center" style="padding:28px 32px 36px;font-family:' + SANS + ';font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#897e70;">' +
    '<a href="' + esc(SITE_URL) + '" style="color:#897e70;text-decoration:none;">wedding.henryhe.me</a></td></tr>';
}

function contactLine() {
  return 'Questions? Email <a href="mailto:' + SENDER_EMAIL + '" style="color:#c8943a;text-decoration:none;">' + SENDER_EMAIL + '</a>.';
}

// ---- Confirmation (first-time and "updated") ----
function confirmationHtml(o) {
  var party = o.party;
  var names = party.map(function(p) { return esc(personName(p)); }).join('<br>');
  var diet = party.filter(function(p) { return p.dietary; })
    .map(function(p) { return esc(p.first || personName(p)) + ': ' + esc(p.dietary); }).join('<br>');

  var rows = [
    ['Attending', 'Joyfully accept'],
    ['Party of ' + party.length, names]
  ];
  if (diet) rows.push(['Dietary', diet]);
  if (o.message) rows.push(['Comments', esc(o.message).replace(/\r?\n/g, '<br>')]);

  var greeting = o.greeting ? 'Thank you for your response, ' + esc(o.greeting) + '.' : 'Thank you for your response.';
  var intro = (o.isUpdate ? 'We\u2019ve updated your RSVP. ' : '') +
    'Keep this email for reference. It includes important information about this event.';

  var inner =
    (o.isUpdate ? bannerRow('Updated RSVP \u00b7 replaces your earlier confirmation') : '') +
    heroRow() +
    namesRow(o.isUpdate ? '' : 'RSVP confirmed', true) +
    thankYouRow(greeting, intro) +
    sectionHeadingRow(o.isUpdate ? 'Your updated response' : 'Your response') +
    detailRows(rows) +
    buttonsRow(linkButton('Google Calendar', GCAL_URL, false) + linkButton('Apple / Outlook', ICS_URL, false) + linkButton('Directions', MAPS_URL, false)) +
    noteRow('Need to change something? Use your <a href="' + esc(o.link) + '" style="color:#c8943a;text-decoration:none;">personal RSVP link</a> again, or email <a href="mailto:' + SENDER_EMAIL + '" style="color:#c8943a;text-decoration:none;">' + SENDER_EMAIL + '</a>.') +
    footerRow();

  return emailShell('Your RSVP for Sabrina & Henry\u2019s wedding on June 5, 2027 is confirmed.', inner);
}

function confirmationText(o) {
  var lines = [];
  lines.push(o.greeting ? 'Thank you for your response, ' + o.greeting + '.' : 'Thank you for your response.');
  lines.push((o.isUpdate ? 'We\'ve updated your RSVP (this replaces your earlier confirmation). ' : '') +
    'Keep this email for reference. It includes important information about this event.');
  lines.push('');
  lines.push('YOUR ' + (o.isUpdate ? 'UPDATED ' : '') + 'RESPONSE');
  lines.push('Attending: Joyfully accept');
  lines.push('Party of ' + o.party.length + ': ' + o.party.map(personName).join(', '));
  o.party.forEach(function(p) { if (p.dietary) lines.push('Dietary (' + (p.first || personName(p)) + '): ' + p.dietary); });
  if (o.message) lines.push('Comments: ' + o.message);
  lines.push('');
  lines.push('Website: ' + SITE_URL);
  lines.push('Add to calendar (Apple / Outlook): ' + ICS_URL);
  lines.push('Add to calendar (Google): ' + GCAL_URL);
  lines.push('Directions: ' + MAPS_URL);
  lines.push('Change your response: ' + o.link);
  lines.push('Questions? ' + SENDER_EMAIL);
  return lines.join('\n');
}

// ---- Changed from yes to no ----
function declineHtml(o) {
  var names = o.party.map(function(p) { return esc(personName(p)); }).join(', ');
  var greeting = o.greeting ? 'Thank you for letting us know, ' + esc(o.greeting) + '.' : 'Thank you for letting us know.';

  var inner =
    heroRow() +
    namesRow('RSVP updated', false) +
    thankYouRow(greeting, 'We\u2019ve updated your RSVP to <span style="color:#e8e0d0;">regretfully declined</span>. We\u2019ll miss celebrating with you.') +
    detailRows([
      ['Your response', 'Regretfully decline'],
      ['Guests', names]
    ]) +
    noteRow('If your plans change, you can update your response using your personal RSVP link.') +
    buttonsRow(linkButton('Update my RSVP', o.link, true)) +
    noteRow(contactLine()) +
    footerRow();

  return emailShell('We\u2019ve updated your RSVP for Sabrina & Henry\u2019s wedding.', inner);
}

function declineText(o) {
  return [
    o.greeting ? 'Thank you for letting us know, ' + o.greeting + '.' : 'Thank you for letting us know.',
    'We\'ve updated your RSVP to regretfully declined. We\'ll miss celebrating with you.',
    '',
    'Your response: Regretfully decline',
    'Guests: ' + o.party.map(personName).join(', '),
    '',
    'If your plans change, you can update your response using your personal RSVP link:',
    o.link,
    '',
    'Questions? ' + SENDER_EMAIL
  ].join('\n');
}

// =====================================================================
// TESTING HELPERS  (NEW) -- run these from the Apps Script editor (Run menu)
// =====================================================================
// Shows which "Send mail as" addresses the script account can use. Look for sabplushen@gmail.com in the log.
function checkSenderAlias() {
  Logger.log("Script account: " + Session.getEffectiveUser().getEmail());
  Logger.log("Aliases: " + JSON.stringify(GmailApp.getAliases()));
  Logger.log("Daily mail quota remaining: " + MailApp.getRemainingDailyQuota());
}

// Sends one of each email type (confirmation, updated, decline notice) to the script account's own inbox.
// Does not touch the RSVPs sheet. Also the easiest way to authorise Gmail access the first time.
function sendTestEmails() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var me = Session.getEffectiveUser().getEmail();
  var link = LINK_BASE + "test1";
  var party = [
    { first: "Jane", last: "Doe", email: me, dietary: "vegetarian" },
    { first: "John", last: "Doe", email: me, dietary: "" },
    { first: "Emma", last: "Doe", email: "", dietary: "nut allergy" }
  ];
  var base = { greeting: "Jane", party: party, message: "Can't wait!", link: link };

  sendOne(ss, "test1", me, "TEST confirmation", "[TEST] " + SUBJECT_CONFIRMED,
    confirmationHtml({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: false }),
    confirmationText({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: false }));

  sendOne(ss, "test1", me, "TEST updated confirmation", "[TEST] " + SUBJECT_UPDATED,
    confirmationHtml({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: true }),
    confirmationText({ greeting: base.greeting, party: party, message: base.message, link: link, isUpdate: true }));

  sendOne(ss, "test1", me, "TEST decline notice", "[TEST] " + SUBJECT_UPDATED,
    declineHtml({ greeting: "Jane", party: party, link: link }),
    declineText({ greeting: "Jane", party: party, link: link }));
}

// =====================================================================
// SHEET HELPERS: menu "Wedding" > "Fill missing IDs & links"   -- unchanged
// =====================================================================
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Wedding")
    .addItem("Fill missing IDs & links", "fillMissingIdsAndLinks")
    .addToUi();
}

function fillMissingIdsAndLinks() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Guests");
  if (!sheet) return;
  var linkCol = 5 + GUEST_SLOTS * 3 + 1;           // "Link" column
  var last = sheet.getLastRow();
  if (last < 2) return;

  var data = sheet.getRange(2, 1, last - 1, linkCol).getValues();
  var used = {};
  data.forEach(function(r) { if (r[0]) used[String(r[0]).trim().toLowerCase()] = true; });

  var chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  function newId() {
    var id;
    do {
      id = "";
      for (var i = 0; i < 5; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
    } while (used[id] || !/[a-z]/.test(id));        // always include a letter so Sheets never reads it as a number
    used[id] = true;
    return id;
  }

  for (var i = 0; i < data.length; i++) {
    var hasName = data[i][1] || data[i][2];
    if (!data[i][0] && hasName) data[i][0] = newId();
    data[i][linkCol - 1] = data[i][0] ? LINK_BASE + data[i][0] : "";
  }
  sheet.getRange(2, 1, data.length, 1).setNumberFormat("@").setValues(data.map(function(r) { return [r[0]]; }));
  sheet.getRange(2, linkCol, data.length, 1).setValues(data.map(function(r) { return [r[linkCol - 1]]; }));
}

// =====================================================================
// DELIVERABILITY TEST: no links, no images, no buttons
// =====================================================================
var TEST_RECIPIENT = "medvitalscanada@gmail.com";   // the friend whose spam folder caught it

// forrestyihanlin@hotmail.com
//bigpenguinsax@gmail.com

function testPlain() { sendNoLinksTest_(false); }   // run this first
function testStyledNoLinks() { sendNoLinksTest_(true); }   // run this second

function sendNoLinksTest_(styled) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var party = [
    { first: "Test", last: "Guest", dietary: "" }
  ];
  var greeting = "Thank you for your response, Test.";
  var intro = "Keep this email for reference. We are so happy you can celebrate with us on June 5, 2027 at The Pearle Hotel in Burlington. Guests arrive at 4:30 pm and the ceremony begins at 5:00 pm.";
  var type = styled ? "TEST styled no links" : "TEST plain no links";

  // Plain text only: no URLs and no email addresses, since mail clients auto-link both
  var text = [
    greeting,
    intro,
    "",
    "YOUR RESPONSE",
    "Attending: Joyfully accept",
    "Party of 1: Test Guest",
    "",
    "If you need to change anything, just reply to this email."
  ].join("\n");

  var opts = { name: SENDER_NAME };
  if (styled) {
    var inner =
      namesRow("RSVP confirmed", true) +
      thankYouRow(greeting, intro) +
      sectionHeadingRow("Your response") +
      detailRows([["Attending", "Joyfully accept"], ["Party of 1", "Test Guest"]]) +
      noteRow("If you need to change anything, just reply to this email.");
    var html = emailShell("Your RSVP is confirmed.", inner).replace(/<link[^>]*>/, "");
    // The shell's footer is not used here, so the HTML contains no <a> tags or <img> tags
    opts.htmlBody = html;
  }

  try {
    GmailApp.sendEmail(TEST_RECIPIENT, "[TEST] RSVP confirmed \u00b7 Sabrina & Henry", text, opts);
    logMail(ss, "test", TEST_RECIPIENT, type, "sent");
  } catch (err) {
    logMail(ss, "test", TEST_RECIPIENT, type, "ERROR: " + err);
  }
}

function testResend() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var to = "forrestl@spotify.com";
  var party = [{ first: "Test", last: "Guest", email: to, dietary: "" }];
  var o = { greeting: "Test", party: party, message: "", isUpdate: false, link: LINK_BASE + "test1" };

  var r = sendViaResend_(to, "[TEST] " + SUBJECT_CONFIRMED, confirmationHtml(o), confirmationText(o));
  logMail(ss, "test", to, "TEST Resend", r.ok ? "sent via Resend (" + r.id + ")" : "FAILED: " + r.error);
  Logger.log(JSON.stringify(r));
}
