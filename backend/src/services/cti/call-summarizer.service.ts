import { config } from '../../config/env.js';

export interface StructuredCallSummary {
  summary: string;
  sentiment: 'Positive' | 'Neutral' | 'Negative';
  intent: string;
  budgetInr?: string;
  leadScore: number;
  nextAction: string;
  callbackTimeIst?: string;
  source: 'llm' | 'heuristic';
}

export interface SummarizeCallInput {
  transcript?: string;
  direction: 'inbound' | 'outbound';
  contactName?: string;
  durationSec: number;
  agentMode: 'ai' | 'human' | 'hybrid';
}

function extractBudgetInr(text: string): string | undefined {
  const crore = text.match(/(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:cr|crore|crores)\b/i);
  if (crore) return `₹${crore[1]} Cr`;

  const lakh = text.match(/(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:l|lac|lacs|lakh|lakhs)\b/i);
  if (lakh) return `₹${lakh[1]} Lakh`;

  const inr = text.match(/(?:₹|rs\.?\s*|inr\s*)(\d[\d,]*(?:\.\d+)?)\s*(k)?\b/i);
  if (inr) return `₹${inr[1]}${inr[2] ? 'k' : ''}`;

  return undefined;
}

function extractCallbackIst(text: string): string | undefined {
  const m = text.match(
    /(?:call\s*(?:me\s*)?(?:back\s*)?(?:at|after|by)?|tomorrow\s+at|today\s+at|aaj|kal)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*ist)?)/i
  );
  if (m) {
    const raw = m[1].trim().toUpperCase();
    const prefix = /tomorrow|kal/i.test(m[0]) ? 'Tomorrow ' : '';
    return raw.includes('IST') ? `${prefix}${raw}` : `${prefix}${raw} IST`;
  }
  const bare = text.match(/\b(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i);
  if (bare && /call|slot|callback|meeting|visit|demo|baat/i.test(text)) {
    return `${bare[1].trim().toUpperCase()} IST`;
  }
  return undefined;
}

export function heuristicSummarizeCall(input: SummarizeCallInput): StructuredCallSummary {
  const text = (input.transcript || '').trim();
  const lower = text.toLowerCase();

  let sentiment: 'Positive' | 'Neutral' | 'Negative' = 'Neutral';
  const posHits = (lower.match(/\b(yes|interested|great|sure|book|confirm|thanks|thank you|good|ha|haan|theek|accha|send|whatsapp|demo)\b/g) || []).length;
  const negHits = (lower.match(/\b(no|not interested|busy|stop|don't call|remove|cancel|expensive|angry|bad|nahi|mat karo)\b/g) || []).length;
  if (posHits > negHits) sentiment = 'Positive';
  else if (negHits > posHits) sentiment = 'Negative';

  let intent = 'General Inquiry';
  if (/site\s*visit|bhk|flat|villa|property|plot/i.test(text)) intent = 'Property / Site Visit';
  else if (/cod|order|dispatch|delivery|rto|prepaid|upi/i.test(text)) intent = 'Order Confirmation';
  else if (/price|pricing|cost|quote|fee|plan|budget|₹|lakh|crore/i.test(text)) intent = 'Pricing & Quote';
  else if (/course|batch|exam|syllabus|admission|coaching/i.test(text)) intent = 'Course Counselling';
  else if (/emi|payment|renewal|invoice|due|razorpay/i.test(text)) intent = 'Payment / Renewal';
  else if (/complaint|issue|refund|broken|not working|support/i.test(text)) intent = 'Support / Escalation';
  else if (/callback|call me|tomorrow|kal|demo|meeting|book/i.test(text)) intent = 'Callback Request';

  const budgetInr = extractBudgetInr(text);
  const callbackTimeIst = extractCallbackIst(text);

  let leadScore = 45;
  if (sentiment === 'Positive') leadScore += 25;
  if (sentiment === 'Negative') leadScore -= 25;
  if (budgetInr) leadScore += 15;
  if (callbackTimeIst) leadScore += 10;
  if (input.durationSec >= 60) leadScore += 5;
  leadScore = Math.max(0, Math.min(100, leadScore));

  let nextAction = 'Log outcome and send WhatsApp summary';
  if (callbackTimeIst) nextAction = `Schedule callback for ${callbackTimeIst}`;
  else if (sentiment === 'Negative' && /stop|don't call|dnd|mat karo/i.test(text)) nextAction = 'Add number to DND / opt-out list';
  else if (intent === 'Pricing & Quote' || budgetInr) nextAction = 'Send INR quotation & brochure on WhatsApp';
  else if (intent === 'Support / Escalation') nextAction = 'Assign ticket to human support specialist';

  const who = input.contactName || 'Caller';
  const summary = text
    ? `${input.direction === 'inbound' ? 'Inbound' : 'Outbound'} ${input.agentMode.toUpperCase()} call with ${who} (${input.durationSec}s). Intent: ${intent}${budgetInr ? `, Budget: ${budgetInr}` : ''}${callbackTimeIst ? `, Callback: ${callbackTimeIst}` : ''}. Sentiment: ${sentiment}.`
    : `${input.direction === 'inbound' ? 'Inbound' : 'Outbound'} ${input.agentMode.toUpperCase()} call with ${who} (${input.durationSec}s). No transcript captured.`;

  return {
    summary,
    sentiment,
    intent,
    budgetInr,
    leadScore,
    nextAction,
    callbackTimeIst,
    source: 'heuristic',
  };
}

function buildExtractionPrompt(input: SummarizeCallInput): string {
  return [
    'Analyze this Indian business phone call transcript and return STRICT JSON only with keys:',
    'summary (1-2 concise sentences), sentiment ("Positive"|"Neutral"|"Negative"),',
    'intent (short phrase), budgetInr (string like "₹25 Lakh" or null),',
    'leadScore (integer 0-100), nextAction (concise action), callbackTimeIst (string like "Tomorrow 4:00 PM IST" or null).',
    `Direction: ${input.direction}, Mode: ${input.agentMode}, Contact: ${input.contactName || 'Customer'}, Duration: ${input.durationSec}s.`,
    'Transcript:',
    (input.transcript || '').slice(0, 6000),
  ].join('\n');
}

function parseLlmJson(raw: string): Partial<StructuredCallSummary> | null {
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const obj = JSON.parse(match[0]);
    return {
      summary: typeof obj.summary === 'string' ? obj.summary.trim() : undefined,
      sentiment:
        obj.sentiment === 'Positive' || obj.sentiment === 'Negative' || obj.sentiment === 'Neutral'
          ? obj.sentiment
          : undefined,
      intent: typeof obj.intent === 'string' ? obj.intent.trim() : undefined,
      budgetInr: typeof obj.budgetInr === 'string' && obj.budgetInr.trim() ? obj.budgetInr.trim() : undefined,
      leadScore: typeof obj.leadScore === 'number' ? Math.max(0, Math.min(100, Math.round(obj.leadScore))) : undefined,
      nextAction: typeof obj.nextAction === 'string' ? obj.nextAction.trim() : undefined,
      callbackTimeIst:
        typeof obj.callbackTimeIst === 'string' && obj.callbackTimeIst.trim()
          ? obj.callbackTimeIst.trim()
          : undefined,
    };
  } catch {
    return null;
  }
}

async function callOpenAiCompatible(baseUrl: string, apiKey: string, model: string, prompt: string): Promise<string | null> {
  const resp = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: 'system', content: 'You extract structured CRM call intelligence as valid JSON only.' },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) return null;
  const data: any = await resp.json().catch(() => null);
  return data?.choices?.[0]?.message?.content || null;
}

async function callGemini(apiKey: string, model: string, prompt: string): Promise<string | null> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) return null;
  const data: any = await resp.json().catch(() => null);
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
}

export async function summarizeCallTranscript(input: SummarizeCallInput): Promise<StructuredCallSummary> {
  const fallback = heuristicSummarizeCall(input);
  if (!input.transcript || input.transcript.trim().length < 10) {
    return fallback;
  }

  const prompt = buildExtractionPrompt(input);
  let raw: string | null = null;

  try {
    if (config.openai.apiKey) {
      raw = await callOpenAiCompatible('https://api.openai.com/v1', config.openai.apiKey, config.openai.model || 'gpt-4o-mini', prompt);
    } else if (config.deepseek.apiKey) {
      raw = await callOpenAiCompatible(config.deepseek.baseUrl, config.deepseek.apiKey, config.deepseek.model || 'deepseek-chat', prompt);
    } else if (config.gemini.apiKey) {
      raw = await callGemini(config.gemini.apiKey, config.gemini.model || 'gemini-2.0-flash', prompt);
    }
  } catch {
    return fallback;
  }

  if (!raw) return fallback;
  const parsed = parseLlmJson(raw);
  if (!parsed || !parsed.summary) return fallback;

  return {
    summary: parsed.summary,
    sentiment: parsed.sentiment || fallback.sentiment,
    intent: parsed.intent || fallback.intent,
    budgetInr: parsed.budgetInr ?? fallback.budgetInr,
    leadScore: parsed.leadScore ?? fallback.leadScore,
    nextAction: parsed.nextAction || fallback.nextAction,
    callbackTimeIst: parsed.callbackTimeIst ?? fallback.callbackTimeIst,
    source: 'llm',
  };
}
