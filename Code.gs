var HEADERS = [
  "Timestamp", "Guest ID", "First Name", "Last Name",
  "Email", "Attending", "# Guests", "Dietary", "Message", "Guest Type"
];

function doPost(e) {
  try {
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

    // One extra row per additional guest (only if attending)
    if (data.attending === "yes" && data.plusOnes && data.plusOnes.length) {
      data.plusOnes.forEach(function(p) {
        rows.push([
          now,
          data.id      || "",   // same Guest ID, so you can group the party
          p.firstName  || "",
          p.lastName   || "",
          p.email      || "",
          "yes",
          "",
          p.dietary    || "",
          "",
          "Plus-one"
        ]);
      });
    }

    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);

    return ContentService
      .createTextOutput(JSON.stringify({ result: "success" }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch(err) {
    return ContentService
      .createTextOutput(JSON.stringify({ result: "error", error: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ===== GUEST LIST (read from the "Guests" tab) =====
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

// ===== SHEET HELPERS: menu "Wedding" > "Fill missing IDs & links" =====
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
