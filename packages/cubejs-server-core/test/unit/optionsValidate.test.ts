import { validateOptions } from '../../src/core/optionsValidate';

describe('validateOptions scheduledRefreshTimeZones', () => {
  test('accepts valid IANA timezones', () => {
    expect(() => validateOptions({ scheduledRefreshTimeZones: ['UTC', 'America/New_York'] })).not.toThrow();
  });

  test('accepts a function', () => {
    expect(() => validateOptions({ scheduledRefreshTimeZones: async () => ['UTC'] })).not.toThrow();
  });

  test('accepts timezones case-insensitively', () => {
    expect(() => validateOptions({ scheduledRefreshTimeZones: ['utc', 'america/new_york'] })).not.toThrow();
  });

  test('returns canonical timezone names', () => {
    expect(validateOptions({ scheduledRefreshTimeZones: ['utc', 'america/new_york'] }))
      .toEqual({ scheduledRefreshTimeZones: ['UTC', 'America/New_York'] });
  });

  test('rejects an invalid timezone with a descriptive message', () => {
    expect(() => validateOptions({ scheduledRefreshTimeZones: ['Not/AZone'] }))
      .toThrow(/valid IANA time zone name/);
  });

  test('names the offending value in the error message', () => {
    expect(() => validateOptions({ scheduledRefreshTimeZones: ['UTC', 'Europ/Berlin'] }))
      .toThrow(/Europ\/Berlin/);
  });
});

describe('validateOptions sanitized result', () => {
  test('preserves function options by reference', () => {
    const driverFactory = () => ({ type: 'postgres' });
    const validated = validateOptions({ driverFactory });

    expect(validated.driverFactory).toBe(driverFactory);
  });

  test('does not mutate the input', () => {
    const options = { scheduledRefreshTimeZones: ['utc'] };
    const validated = validateOptions(options);

    expect(options.scheduledRefreshTimeZones).toEqual(['utc']);
    expect(validated).not.toBe(options);
  });
});

describe('validateOptions checkCubeAccess', () => {
  test('accepts a function and keeps it', () => {
    const checkCubeAccess = async (): Promise<null> => null;

    expect(validateOptions({ checkCubeAccess }).checkCubeAccess).toBe(checkCubeAccess);
  });

  test('rejects anything else', () => {
    expect(() => validateOptions({ checkCubeAccess: true })).toThrow(/checkCubeAccess/);
  });

  test('is refused with the legacy planner only', () => {
    const before = process.env.CUBEJS_TESSERACT_SQL_PLANNER;
    const checkCubeAccess = async (): Promise<null> => null;

    try {
      process.env.CUBEJS_TESSERACT_SQL_PLANNER = 'false';
      expect(() => validateOptions({ checkCubeAccess })).toThrow(/"checkCubeAccess" needs the Tesseract SQL planner.*CUBEJS_TESSERACT_SQL_PLANNER/);
      expect(() => validateOptions({})).not.toThrow();
      process.env.CUBEJS_TESSERACT_SQL_PLANNER = 'true';
      expect(() => validateOptions({ checkCubeAccess })).not.toThrow();
    } finally {
      if (before === undefined) {
        delete process.env.CUBEJS_TESSERACT_SQL_PLANNER;
      } else {
        process.env.CUBEJS_TESSERACT_SQL_PLANNER = before;
      }
    }
  });
});
