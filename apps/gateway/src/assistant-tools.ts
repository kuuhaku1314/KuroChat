import { calculate } from "./calculator.ts";

export const maxAssistantToolRounds = 2;

const timeTool = {
  type: "function", name: "get_current_time",
  description: "Get the current date, time, and weekday from the server in the device timezone or an explicitly requested IANA timezone. Use for questions about now or relative dates.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      timezone: { type: ["string", "null"], description: "The requested IANA timezone, or null for the device timezone." },
    },
    required: ["timezone"],
    additionalProperties: false,
  },
} as const;

const calculatorTool = {
  type: "function", name: "calculate",
  description: "Evaluate exact decimal arithmetic. Supports parentheses, unary signs, +, -, *, /, and ^ (bounded integer powers). Write percentages as fractions such as 15/100. Returns a decimal string and whether it is exact.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      expression: { type: "string", description: "A numeric expression, for example (1299*3)*(1-15/100)." },
    },
    required: ["expression"],
    additionalProperties: false,
  },
} as const;

export const assistantTools = [timeTool, calculatorTool] as const;
export type AssistantToolName = typeof assistantTools[number]["name"];
export const assistantToolPhases = { get_current_time: "checking_time", calculate: "calculating" } as const;

function formatTimezone(timezone?: string, allowOffset = false) {
  if (!timezone || (!/^[A-Za-z][A-Za-z0-9_+./-]{0,63}$/.test(timezone) &&
      !(allowOffset && /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/.test(timezone)))) return;
  const timeZone = /^[+-]00:00$/.test(timezone) ? "UTC" : timezone;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

const invalidArguments = () => ({ ok: false, error: { code: "INVALID_ARGUMENT", message: "The tool arguments are invalid." } });

export function currentTime(requested: string | null, deviceTimezone?: string, now = new Date()) {
  const explicit = requested === null ? undefined : formatTimezone(requested);
  if (requested !== null && !explicit) {
    return { ok: false, error: { code: "INVALID_TIMEZONE", message: "Use a valid IANA timezone such as Asia/Shanghai." } };
  }
  const device = explicit ? undefined : formatTimezone(deviceTimezone, true);
  const formatter = explicit ?? device ?? formatTimezone("UTC")!;
  const { year, month, day, hour, minute, second, weekday, timeZoneName } =
    Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  const localDate = `${year}-${month}-${day}`;
  const localTime = `${hour}:${minute}:${second}`;
  const offset = timeZoneName === "GMT" ? "+00:00" : timeZoneName.slice(3);
  return {
    ok: true,
    data: {
      timezone: formatter.resolvedOptions().timeZone, localDate, localTime, weekday,
      iso8601: `${localDate}T${localTime}${offset}`, utc: now.toISOString(),
      source: explicit ? "requested" : device ? "device" : "utc_fallback",
    },
  };
}

export function runAssistantTool(name: AssistantToolName, text: string | undefined, deviceTimezone?: string) {
  if (typeof text !== "string" || text.length > 4096) return invalidArguments();
  let args: unknown;
  try { args = JSON.parse(text); } catch { return invalidArguments(); }
  if (!args || typeof args !== "object" || Object.keys(args).length !== 1) return invalidArguments();
  if (name === timeTool.name && "timezone" in args && (args.timezone === null || typeof args.timezone === "string")) {
    return currentTime(args.timezone, deviceTimezone);
  }
  if (name === calculatorTool.name && "expression" in args && typeof args.expression === "string") {
    return calculate(args.expression);
  }
  return invalidArguments();
}
