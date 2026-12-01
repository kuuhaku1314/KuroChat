type Fraction = { numerator: bigint; denominator: bigint };

class ArithmeticError extends Error {
  readonly code: "INVALID_EXPRESSION" | "DIVISION_BY_ZERO" | "CALCULATION_LIMIT";

  constructor(code: ArithmeticError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const invalid = () => new ArithmeticError("INVALID_EXPRESSION", "Use decimal numbers, parentheses, and the operators + - * / ^.");
const limit = () => new ArithmeticError("CALCULATION_LIMIT", "The expression or result exceeds the calculation limits.");
const abs = (value: bigint) => value < 0n ? -value : value;

function fraction(numerator: bigint, denominator = 1n): Fraction {
  if (!denominator) throw new ArithmeticError("DIVISION_BY_ZERO", "Division by zero is undefined.");
  let left = abs(numerator);
  let right = abs(denominator);
  while (right) [left, right] = [right, left % right];
  const divisor = denominator < 0n ? -left : left;
  const reduced = { numerator: numerator / divisor, denominator: denominator / divisor };
  if (abs(reduced.numerator).toString().length > 512 || reduced.denominator.toString().length > 512) throw limit();
  return reduced;
}

function pow(base: Fraction, exponent: Fraction) {
  if (exponent.denominator !== 1n || abs(exponent.numerator) > 1000n) {
    throw new ArithmeticError("CALCULATION_LIMIT", "Exponents must be integers between -1000 and 1000.");
  }
  if (exponent.numerator < 0n) base = fraction(base.denominator, base.numerator);
  let remaining = abs(exponent.numerator);
  let result = fraction(1n);
  while (remaining) {
    if (remaining % 2n) result = fraction(result.numerator * base.numerator, result.denominator * base.denominator);
    remaining /= 2n;
    if (remaining) base = fraction(base.numerator * base.numerator, base.denominator * base.denominator);
  }
  return result;
}

function parse(expression: string): Fraction {
  if (!expression.trim()) throw invalid();
  if (expression.length > 512) throw limit();
  const tokens = expression.match(/\d+(?:\.\d*)?|\.\d+|[+\-*/^()]|\S/g) ?? [];
  if (tokens.length > 128) throw limit();
  let index = 0;

  function sum(depth: number): Fraction {
    let result = product(depth);
    while (tokens[index] === "+" || tokens[index] === "-") {
      const operator = tokens[index++];
      const next = product(depth);
      const term = next.numerator * result.denominator;
      result = fraction(result.numerator * next.denominator + (operator === "+" ? term : -term),
        result.denominator * next.denominator);
    }
    return result;
  }

  function product(depth: number): Fraction {
    let result = unary(depth);
    while (tokens[index] === "*" || tokens[index] === "/") {
      const operator = tokens[index++];
      const next = unary(depth);
      result = operator === "*" ? fraction(result.numerator * next.numerator, result.denominator * next.denominator)
        : fraction(result.numerator * next.denominator, result.denominator * next.numerator);
    }
    return result;
  }

  function unary(depth: number): Fraction {
    if (depth > 32) throw limit();
    const operator = tokens[index];
    if (operator === "+" || operator === "-") {
      index++;
      const next = unary(depth + 1);
      return operator === "+" ? next : { ...next, numerator: -next.numerator };
    }
    const base = primary(depth);
    if (tokens[index] !== "^") return base;
    index++;
    return pow(base, unary(depth + 1));
  }

  function primary(depth: number): Fraction {
    const token = tokens[index++];
    if (token === "(") {
      const result = sum(depth + 1);
      if (tokens[index++] !== ")") throw invalid();
      return result;
    }
    if (!token || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) throw invalid();
    const [whole, decimal = ""] = token.split(".");
    return fraction(BigInt(whole + decimal), 10n ** BigInt(decimal.length));
  }

  const result = sum(0);
  if (index !== tokens.length) throw invalid();
  return result;
}

export function calculate(expression: string) {
  try {
    const { numerator, denominator } = parse(expression);
    const decimalPlaces = 24;
    const scale = 10n ** BigInt(decimalPlaces);
    const scaled = abs(numerator) * scale;
    const remainder = scaled % denominator;
    // Round half away from zero when the result needs more decimal places.
    const rounded = scaled / denominator + (remainder * 2n >= denominator ? 1n : 0n);
    const integer = (rounded / scale).toString();
    if (integer.length > 96) throw limit();
    const decimal = (rounded % scale).toString().padStart(decimalPlaces, "0").replace(/0+$/, "");
    const value = (numerator < 0n && rounded ? "-" : "") + integer + (decimal ? "." + decimal : "");
    return { ok: true, data: { value, exact: remainder === 0n, ...(remainder ? { decimalPlaces } : {}) } };
  } catch (error) {
    if (!(error instanceof ArithmeticError)) throw error;
    return { ok: false, error: { code: error.code, message: error.message } };
  }
}
