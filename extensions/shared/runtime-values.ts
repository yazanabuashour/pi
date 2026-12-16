import { Type } from "typebox";
import { Value } from "typebox/value";

const numberSchema = Type.Number();

const recordSchema = Type.Record(Type.String(), Type.Any());

const stringSchema = Type.String();

export interface RuntimeRecord {
  [key: string]: RuntimeValue;
}

export type RuntimeValue =
  | bigint
  | boolean
  | null
  | number
  | RuntimeRecord
  | readonly RuntimeValue[]
  | string
  | symbol
  | undefined;

export function isNumber(value: RuntimeValue): value is number;
export function isNumber<ValueType>(
  value: ValueType,
): value is ValueType & number;
export function isNumber<ValueType>(
  value: ValueType,
): value is ValueType & number {
  return Value.Check(numberSchema, value);
}

export function isRuntimeRecord<ValueType>(
  value: ValueType,
): value is ValueType & RuntimeRecord {
  return Value.Check(recordSchema, value);
}

export function isString(value: RuntimeValue): value is string;
export function isString<ValueType>(
  value: ValueType,
): value is ValueType & string;
export function isString<ValueType>(
  value: ValueType,
): value is ValueType & string {
  return Value.Check(stringSchema, value);
}
