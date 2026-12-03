const { createDomainRoutes } = require("../shared/requestPipeline");

const userRoutes = require("./userRoutes.js");
const groupRoutes = require("./groupRoutes.js");
const patientRoutes = require("./patientRoutes.js");
const sessionRoutes = require("./sessionRoutes.js");
const messageRoutes = require("./messageRoutes.js");
const enrollmentRoutes = require("./enrollmentRoutes.js");
const notesRoutes = require("./notesRoutes.js");
const progressRoutes = require("./progressRoutes.js");
const concludeRoutes = require("./concludeRoutes.js");
const debriefRoutes = require("./debriefRoutes.js");
const mediaRoutes = require("./mediaRoutes.js");
const feedbackRoutes = require("./feedbackRoutes.js");
const voiceRoutes = require("./voiceRoutes.js");
const empathyRoutes = require("./empathyRoutes.js");

const routeDomains = [
  { domain: "user", routes: createDomainRoutes("user", userRoutes) },
  { domain: "group", routes: createDomainRoutes("group", groupRoutes) },
  { domain: "patient", routes: createDomainRoutes("patient", patientRoutes) },
  { domain: "session", routes: createDomainRoutes("session", sessionRoutes) },
  { domain: "message", routes: createDomainRoutes("message", messageRoutes) },
  { domain: "enrollment", routes: createDomainRoutes("enrollment", enrollmentRoutes) },
  { domain: "notes", routes: createDomainRoutes("notes", notesRoutes) },
  { domain: "progress", routes: createDomainRoutes("progress", progressRoutes) },
  { domain: "conclude", routes: createDomainRoutes("conclude", concludeRoutes) },
  { domain: "debrief", routes: createDomainRoutes("debrief", debriefRoutes) },
  { domain: "media", routes: createDomainRoutes("media", mediaRoutes) },
  { domain: "feedback", routes: createDomainRoutes("feedback", feedbackRoutes) },
  { domain: "voice", routes: createDomainRoutes("voice", voiceRoutes) },
    { domain: "empathy", routes: createDomainRoutes("empathy", empathyRoutes) },];

module.exports = { routeDomains };
