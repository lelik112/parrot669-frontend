"use strict";
const fs = require("node:fs");
const RESULT = new Set(["passed","failed","timedOut","skipped","interrupted"]);
const FINAL = new Set(["passed","failed","timedout","interrupted"]);
module.exports = class BoundedReporter {
  constructor() {
    this.file = process.env.PARROT_TEST_EVENTS;
    if (!this.file) throw new Error("Missing test event path");
    this.bytes = 0;
  }
  printsToStdio() { return true; }
  add(row) {
    const line = JSON.stringify(row) + "\n";
    this.bytes += Buffer.byteLength(line,"utf8");
    if (this.bytes > 256 * 1024) throw new Error("Test event limit exceeded");
    fs.appendFileSync(this.file,line,{encoding:"utf8",mode:0o600});
  }
  onBegin(_config, suite) {
    const ids = suite.allTests().map(t => t.id);
    if (ids.length > 141 || ids.some(id => typeof id !== "string" || !id || Buffer.byteLength(id)>128)) throw new Error("Invalid listed IDs");
    this.add(["begin",ids]);
  }
  onTestEnd(test, result) {
    if (typeof test.id !== "string" || !test.id || Buffer.byteLength(test.id)>128 || !RESULT.has(result.status) || !Number.isSafeInteger(result.retry) || result.retry<0) throw new Error("Invalid test outcome");
    this.add(["test",test.id,result.status,result.retry]);
  }
  onError() { this.add(["error"]); }
  onEnd(result) {
    if (!FINAL.has(result.status)) throw new Error("Invalid overall result");
    this.add(["end",result.status]);
  }
};
