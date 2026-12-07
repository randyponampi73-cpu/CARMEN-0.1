export const ENGINEERING_WORKFLOW_STATES = [
  'REQUEST_RECEIVED',
  'REQUEST_UNDERSTANDING',
  'PROJECT_INSPECTION',
  'CONTEXT_RETRIEVAL',
  'REQUIREMENTS_ANALYSIS',
  'ENGINEERING_PLANNING',
  'PLAN_VALIDATION',
  'IMPLEMENTATION',
  'TOOL_EXECUTION',
  'BUILD_VERIFICATION',
  'TEST_VERIFICATION',
  'SECURITY_REVIEW',
  'REGRESSION_REVIEW',
  'RESULT_REPORTING',
] as const;

export type EngineeringWorkflowState = (typeof ENGINEERING_WORKFLOW_STATES)[number];

export type WorkflowTaskKind =
  | 'simple_text'
  | 'standard_feature'
  | 'database_change'
  | 'auth_security'
  | 'dependency_change'
  | 'cross_module_refactor'
  | 'deployment'
  | 'enterprise_fullstack';

export interface WorkflowClassification {
  kind: WorkflowTaskKind;
  complexity: 'low' | 'medium' | 'high';
  touchesDatabase: boolean;
  touchesAuthOrSecurity: boolean;
  touchesDependencies: boolean;
  isCrossModuleRefactor: boolean;
  touchesDeployment: boolean;
  requiredReviews: string[];
  activeStates: EngineeringWorkflowState[];
  skippedStates: Array<{ state: EngineeringWorkflowState; reason: string }>;
  targetFiles?: string[];
  projectEvidence?: {
    projectFileCount: number;
    hasPackageJson: boolean;
    hasBuildScript: boolean;
    hasTests: boolean;
  };
}
