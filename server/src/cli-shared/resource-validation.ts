// @lifecycle canonical - Compatibility adapter over canonical ResourceVerificationService for CLI+MCP callers.
import {
  ResourceVerificationService,
  type ResourceVerificationIssue,
  type ResourceVerificationResult,
  type ResourceVerificationType,
} from '#modules/resources/services/resource-verification-service.js';

export type ResourceValidationType = Exclude<ResourceVerificationType, 'tools'>;
export type ResourceValidationIssue = ResourceVerificationIssue;

const verificationService = new ResourceVerificationService();

/**
 * The CLI reports an inline gate the loader would drop as an error (R117): `cpm validate` and
 * `cpm init` fail on one, and `runValidatedMutation` refuses only one its mutation introduced. An
 * error in a framework's phases file, which stops the server loading it, is reported the same way.
 */
const CLI_CHECKS = { unloadableInlineGates: true, frameworkPhases: true } as const;

export function validateResourceDocument(
  resourceType: ResourceValidationType,
  resourceId: string,
  filePath: string,
  data: unknown
): ResourceVerificationResult {
  return verificationService.validateDocument(resourceType, resourceId, filePath, data, CLI_CHECKS);
}

export function validateResourceFile(
  resourceType: ResourceValidationType,
  resourceId: string,
  filePath: string
): ResourceVerificationResult {
  return verificationService.validateFile(resourceType, resourceId, filePath, CLI_CHECKS);
}

export function formatValidationIssues(issues: ResourceValidationIssue[]): string[] {
  return verificationService.formatIssues(issues);
}
