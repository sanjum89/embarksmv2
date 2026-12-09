import catalogImport from "./catalog-import.js";
import chat from "./chat.js";
import condenseChapter from "./condense-chapter.js";
import contentSearch from "./content-search.js";
import deepResearchChat from "./deep-research-chat.js";
import generateCatalogChapters from "./generate-catalog-chapters.js";
import generateEvidenceBrief from "./generate-evidence-brief.js";
import generateMicroLearning from "./generate-micro-learning.js";
import learnpathChat from "./learnpath-chat.js";
import mirrorAccountContent from "./mirror-account-content.js";
import reflectionQuestions from "./reflection-questions.js";
import resetRathbonesDemo from "./reset-rathbones-demo.js";
import rolePlayChat from "./role-play-chat.js";
import seedRathbonesPersonaSkills from "./seed-rathbones-persona-skills.js";
import superAgentChat from "./super-agent-chat.js";

export const functionHandlers: Record<string, (req: Request) => Promise<Response>> = {
  "embarksmv2-catalog-import": catalogImport,
  "embarksmv2-chat": chat,
  "embarksmv2-condense-chapter": condenseChapter,
  "embarksmv2-content-search": contentSearch,
  "embarksmv2-deep-research-chat": deepResearchChat,
  "embarksmv2-generate-catalog-chapters": generateCatalogChapters,
  "embarksmv2-generate-evidence-brief": generateEvidenceBrief,
  "embarksmv2-generate-micro-learning": generateMicroLearning,
  "embarksmv2-learnpath-chat": learnpathChat,
  "embarksmv2-mirror-account-content": mirrorAccountContent,
  "embarksmv2-reflection-questions": reflectionQuestions,
  "embarksmv2-reset-rathbones-demo": resetRathbonesDemo,
  "embarksmv2-role-play-chat": rolePlayChat,
  "embarksmv2-seed-rathbones-persona-skills": seedRathbonesPersonaSkills,
  "embarksmv2-super-agent-chat": superAgentChat,
};
