"use strict";

// Criteria, scales and wording ported from EC's empathy summaries.
const TOOLS = {
  CARE: {
    maxScale: 5,
    hitThreshold: 4,
    probe: "making_feel_at_ease",
    criteria: [
      "making_feel_at_ease", "letting_tell_story", "really_listening",
      "interested_in_whole_person", "understanding_concerns", "showing_care_compassion",
      "being_positive", "explaining_clearly", "helping_take_control", "making_plan_of_action",
    ],
    labels: {
      making_feel_at_ease: "Making you feel at ease",
      letting_tell_story: "Letting you tell your story",
      really_listening: "Really listening",
      interested_in_whole_person: "Being interested in you as a whole person",
      understanding_concerns: "Fully understanding your concerns",
      showing_care_compassion: "Showing care and compassion",
      being_positive: "Being positive",
      explaining_clearly: "Explaining things clearly",
      helping_take_control: "Helping you take control",
      making_plan_of_action: "Making a plan of action with you",
    },
  },
  PRISM: {
    maxScale: 5,
    hitThreshold: 4,
    probe: "prepare",
    criteria: ["prepare", "recognise", "interact", "self_assess", "master"],
    labels: {
      prepare: "P. Prepare — Orientation & framing",
      recognise: "R. Recognise — Identifying patient cues",
      interact: "I. Interact — Empathic engagement",
      self_assess: "S. Self-Assess — In-conversation monitoring",
      master: "M. Master — Integrated skill delivery",
    },
  },
  NURSE: {
    maxScale: 4,
    hitThreshold: 3,
    probe: "name",
    criteria: ["name", "understand", "respect", "support", "explore"],
    labels: {
      name: "N. Name — Recognize and acknowledge patient emotion",
      understand: "U. Understand — Validate the emotional response",
      respect: "R. Respect — Acknowledge patient strengths and effort",
      support: "S. Support — Communicate partnership and support",
      explore: "E. Explore — Use open-ended questions to deepen understanding",
    },
  },
};

const EMPTY_SUMMARY = {
  overall_score: 0,
  total_messages_evaluated: 0,
  total_criteria_hits: 0,
  total_interactions: 0,
  empathy_interactions: 0,
  empathy_tool: "CARE",
};

function baseTool(rawTool) {
  const tool = String(rawTool || "CARE").replace(/_RELAXED$/, "");
  return Object.hasOwn(TOOLS, tool) ? tool : "CARE";
}

function plural(count, word) {
  return `${count} ${word}${count !== 1 ? "s" : ""}`;
}

// Counts the evaluations that reached the tool's threshold for each criterion.
function buildAggregateSummary(rows, rawTool) {
  const tool = baseTool(rawTool);
  const { criteria, labels, hitThreshold, probe } = TOOLS[tool];
  const totals = Object.fromEntries(criteria.map((key) => [key, 0]));
  let validCount = 0;
  let focus = "";

  for (const { empathy_evaluation: evaluation } of rows) {
    if (!evaluation || typeof evaluation !== "object" || typeof evaluation[probe] !== "number") continue;
    criteria.forEach((key) => { totals[key] += evaluation[key] >= hitThreshold ? 1 : 0; });
    if (!focus) {
      focus = evaluation.feedback?.forward_target
        || (tool === "NURSE" ? evaluation.feedback?.behaviour_goal : "") || "";
    }
    validCount += 1;
  }

  const totalCriteriaHits = criteria.reduce((sum, key) => sum + totals[key], 0);
  const byRate = criteria
    .map((key) => ({ label: labels[key], rate: validCount > 0 ? totals[key] / validCount : 0 }))
    .sort((a, b) => b.rate - a.rate);
  const top = byRate.filter((item) => item.rate >= 0.7).map((item) => item.label).join(", ");
  const low = byRate.filter((item) => item.rate < 0.3).map((item) => item.label).join(", ");

  return {
    overall_score: totalCriteriaHits,
    total_messages_evaluated: validCount,
    total_criteria_hits: totalCriteriaHits,
    empathy_interactions: validCount,
    empathy_tool: tool,
    ...totals,
    summary:
      `Across ${plural(validCount, "evaluated message")}, this student demonstrated ${tool} criteria ` +
      `${plural(totalCriteriaHits, "time")} in total. ` +
      (top ? `Most consistent areas: ${top}. ` : "") +
      (low ? `Areas to develop: ${low}. ` : "") +
      (focus ? `Focus for next session: ${focus}.` : ""),
  };
}

// Summarises one stored full-thread evaluation, clamping scores to the tool's scale.
function summarizeEvaluation(evaluation) {
  const tool = baseTool(evaluation.evaluation_tool);
  const { criteria, maxScale } = TOOLS[tool];
  const scores = Object.fromEntries(criteria.map((key) => {
    const score = evaluation[key];
    return [key, typeof score === "number" ? Math.max(1, Math.min(maxScale, score)) : Math.ceil(maxScale / 2)];
  }));
  const totalCriteriaHits = criteria.reduce((sum, key) => sum + scores[key], 0);
  const averageScore = Math.round((totalCriteriaHits / criteria.length) * 10) / 10;

  const domainScores = tool === "CARE" ? {
    rapport: scores.making_feel_at_ease + scores.letting_tell_story,
    listening: scores.really_listening,
    whole_person: scores.interested_in_whole_person + scores.understanding_concerns,
    affective_empathy: scores.showing_care_compassion,
    communication: scores.being_positive + scores.explaining_clearly,
    shared_planning: scores.helping_take_control + scores.making_plan_of_action,
  } : {};

  const feedback = evaluation.feedback && typeof evaluation.feedback === "object" ? evaluation.feedback : {};
  const strengths = Array.isArray(feedback.strengths) ? [...new Set(feedback.strengths)] : [];
  const suggestions = Array.isArray(feedback.improvement_suggestions)
    ? feedback.improvement_suggestions
    : (Array.isArray(feedback.missed_opportunities) ? feedback.missed_opportunities : []);
  const recommendations = [...new Set(suggestions)];
  const overall = evaluation.judge_reasoning?.overall_assessment || "";
  const score = `${averageScore}/${maxScale}.0`;

  return {
    empathy_tool: evaluation.evaluation_tool || "CARE",
    overall_score: averageScore,
    total_criteria_hits: totalCriteriaHits,
    ...scores,
    ...domainScores,
    summary: overall
      ? `${overall} Latest full-thread score: ${score} across all ${tool} criteria.`
      : `Latest full-thread empathy evaluation average: ${score} across all ${tool} criteria.`,
    strengths: strengths.length > 0 ? strengths : null,
    recommendations: recommendations.length > 0 ? recommendations : null,
    forward_target: feedback.forward_target || feedback.behaviour_goal || null,
  };
}

module.exports = { EMPTY_SUMMARY, baseTool, buildAggregateSummary, summarizeEvaluation };
