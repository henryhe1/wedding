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

function doGet(e) {
  return ContentService
    .createTextOutput(JSON.stringify({ result: "ok", message: "RSVP endpoint live" }))
    .setMimeType(ContentService.MimeType.JSON);
}
