import type { SchemaObject } from '@faultline/core';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

function matchesSingleType(value: unknown, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]));
}

function validateInternal(
  value: unknown,
  schema: SchemaObject,
  path: string,
  errors: string[],
  depth: number,
): void {
  if (depth > 16) return;

  if (value === null) {
    if (schema.nullable === true) return;
    if (Array.isArray(schema.type) && schema.type.includes('null')) return;
    if (schema.type === 'null') return;
    if (schema.const === null || (schema.enum && schema.enum.includes(null))) return;
    if (schema.type) {
      errors.push(`${path}: expected ${Array.isArray(schema.type) ? schema.type.join('|') : schema.type}, got null`);
    }
    return;
  }

  if ('const' in schema && !deepEqual(value, schema.const)) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (schema.enum && !schema.enum.some((opt) => deepEqual(value, opt))) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesSingleType(value, t))) {
      errors.push(`${path}: expected ${allowed.join('|')}, got ${Array.isArray(value) ? 'array' : typeof value}`);
      return;
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: ${value} is less than minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: ${value} exceeds maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: ${value} must be > ${schema.exclusiveMinimum}`);
    } else if (schema.exclusiveMinimum === true && schema.minimum !== undefined && value <= schema.minimum) {
      errors.push(`${path}: ${value} must be > ${schema.minimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: ${value} must be < ${schema.exclusiveMaximum}`);
    } else if (schema.exclusiveMaximum === true && schema.maximum !== undefined && value >= schema.maximum) {
      errors.push(`${path}: ${value} must be < ${schema.maximum}`);
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern) {
      try {
        const re = new RegExp(schema.pattern);
        if (!re.test(value)) {
          errors.push(`${path}: string "${value}" does not match pattern /${schema.pattern}/`);
        }
      } catch {
        // Ignore invalid regex patterns in third-party OpenAPI specs.
      }
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateInternal(value[i], schema.items, `${path}[${i}]`, errors, depth + 1);
      }
    }
  }

  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          validateInternal(obj[key], propSchema, `${path}.${key}`, errors, depth + 1);
        }
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const key of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          errors.push(`${path}: unexpected additional property "${key}"`);
        }
      }
    } else if (typeof schema.additionalProperties === 'object' && schema.additionalProperties) {
      for (const key of Object.keys(obj)) {
        if (!schema.properties || !Object.prototype.hasOwnProperty.call(schema.properties, key)) {
          validateInternal(obj[key], schema.additionalProperties, `${path}.${key}`, errors, depth + 1);
        }
      }
    }
  }

  if (schema.allOf) {
    for (const sub of schema.allOf) {
      validateInternal(value, sub, path, errors, depth + 1);
    }
  }
  if (schema.anyOf && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((sub) => validateSchema(value, sub).valid);
    if (!matched) {
      errors.push(`${path}: value did not match anyOf schema`);
    }
  }
  if (schema.oneOf && schema.oneOf.length > 0) {
    const matches = schema.oneOf.filter((sub) => validateSchema(value, sub).valid).length;
    if (matches !== 1) {
      errors.push(`${path}: value matched ${matches} oneOf schemas (expected 1)`);
    }
  }
}

export function validateSchema(value: unknown, schema: SchemaObject): ValidationResult {
  const errors: string[] = [];
  validateInternal(value, schema, '$', errors, 0);
  return { valid: errors.length === 0, errors };
}
