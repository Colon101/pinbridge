export { validateBuild, DESIGN_MARGIN_UTILIZATION, PIN_WARNING_UTILIZATION, MIN_CLEARANCE_MM, LDO_HEAT_WARNING_W } from './validator';
export { analyzePower, converterInputCurrentMa, effectiveOutputVoltage, ownDraw } from './powerBudget';
export type { PowerAnalysis, Rail, Current, NodePowerDetail } from './powerBudget';
export {
  findBoostConverter,
  findBuckConverter,
  rankBoostConverters,
  findLoadSwitch,
  findMotorDriver,
  findLevelShifter,
  findI2cMux,
  findFlybackDiode,
  findResistor,
  findClearanceHousing,
  findConnectorAdapter,
  findStandardPolarityBattery,
  findHigherRatedReplacement,
  calcCurrentLimitingResistor,
  roundUpToE12,
} from './bridgeFinder';
export type { RankedBridge, SupplyWindow, LoadWindow, SwitchNeed, BusKind, ResistorCalc } from './bridgeFinder';
export { applyBridgeSuggestion, applyBridgeSuggestions, isSwapSuggestion } from './graphMutations';
export { evaluateCatalogCompatibility } from './compatFilter';
export { exportBomCsv, exportWiringChecklistMarkdown } from './exporter';
export {
  buildContext,
  displayName,
  normalizeI2cAddress,
  isMcu,
  isPassThrough,
  isPowerSource,
  isRegulator,
  isSwitchDriver,
  isLevelShifter,
  isI2cMux,
  isDataDrivenLoad,
} from './graphUtils';
export type { GraphContext, ResolvedNode } from './graphUtils';
