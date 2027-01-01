/**
 * Identity scope resolvers: the tenant answers "who", the continuity scope answers "where".
 */
import { describe, expect, it } from '@jest/globals';

import {
  DEFAULT_IDENTITY_SCOPE_ID,
  DEFAULT_TENANT_ID,
  resolveContinuityScopeId,
  resolveTenantId,
} from '../../../src/shared/utils/request-identity-scope.js';

describe('resolveTenantId', () => {
  it('returns the organization id as the tenant', () => {
    expect(resolveTenantId({ organizationId: 'org-a' })).toBe('org-a');
  });

  it('trims the organization id', () => {
    expect(resolveTenantId({ organizationId: '  org-a  ' })).toBe('org-a');
  });

  it.each([
    ['no input', undefined],
    ['no organization', {}],
    ['empty string', { organizationId: '' }],
    ['whitespace', { organizationId: '   ' }],
    ['non-string', { organizationId: 42 }],
    ['the default sentinel', { organizationId: 'default' }],
    ['the padded default sentinel', { organizationId: ' default ' }],
  ])('returns %s as the local tenant', (_label, input) => {
    expect(resolveTenantId(input)).toBe(DEFAULT_TENANT_ID);
    expect(DEFAULT_TENANT_ID).toBe('local');
  });

  it('ignores the workspace', () => {
    expect(resolveTenantId({ workspaceId: 'ws-a' })).toBe('local');
  });
});

describe('resolveContinuityScopeId', () => {
  it('returns the workspace id and ignores the organization id', () => {
    expect(resolveContinuityScopeId({ workspaceId: 'ws-a', organizationId: 'org-a' })).toBe('ws-a');
  });

  it('does not use the organization id as a workspace', () => {
    expect(resolveContinuityScopeId({ organizationId: 'org-a' })).toBe(DEFAULT_IDENTITY_SCOPE_ID);
    expect(resolveContinuityScopeId({ organizationId: 'org-a' }, 'fallback-x')).toBe('fallback-x');
  });

  it('ranks continuityScopeId above the workspace id', () => {
    expect(resolveContinuityScopeId({ continuityScopeId: 'pid-1', workspaceId: 'ws-a' })).toBe(
      'pid-1'
    );
  });

  it.each([
    ['no input', undefined],
    ['blank values', { continuityScopeId: ' ', workspaceId: '' }],
  ])('uses the default fallback for %s', (_label, input) => {
    expect(resolveContinuityScopeId(input)).toBe('default');
  });

  it('uses a caller-supplied fallback', () => {
    expect(resolveContinuityScopeId(undefined, 'caller-default')).toBe('caller-default');
  });
});
