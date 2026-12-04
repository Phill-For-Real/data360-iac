/*
 * Copyright 2025, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { DeletionFailure } from './types.js';

function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value < 600 ? value : undefined;
}

function positiveTimeout(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Retain only known codes and numeric metadata, never provider messages or bodies. */
export function operationFailure(error: unknown): DeletionFailure {
  const value = error as
    | { name?: string; errorCode?: string; statusCode?: number; status?: number; message?: string; timeoutMs?: number }
    | undefined;
  const message = typeof value?.message === 'string' ? value.message : '';
  const envelope = /^Message: ([A-Z_]+)\nHTTP response code: (\d{3})(?:\n|$)/.exec(message);
  const status = value?.statusCode ?? value?.status ?? (envelope ? Number(envelope[2]) : undefined);
  const timeout = value?.timeoutMs ?? Number(/^Request timed out after (\d+)ms$/.exec(message)?.[1]);
  const timeoutMs = positiveTimeout(timeout);
  const provider = value?.errorCode ?? envelope?.[1] ?? value?.name;
  const codes = [
    'INVALID_INPUT',
    'BAD_REQUEST',
    'DEPENDENCY_EXISTS',
    'INVALID_SESSION_ID',
    'INSUFFICIENT_ACCESS',
    'ITEM_NOT_FOUND',
    'NOT_FOUND',
    'RESOURCE_NOT_FOUND',
    'UNKNOWN_EXCEPTION',
    'INTERNAL_ERROR',
  ];
  return {
    code:
      timeoutMs !== undefined ? 'REQUEST_TIMEOUT' : provider && codes.includes(provider) ? provider : 'UNKNOWN_ERROR',
    statusCode: httpStatus(status),
    timeoutMs,
  };
}
