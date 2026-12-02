import { posPrice } from './sap-menu.service';

describe('menu price from a net SAP price', () => {
  it.each([
    ['677.96', '800.00'], // SAP's cent rounding of 800
    ['1694.92', '2000.00'],
    ['105.93', '125.00'], // a real 125 is not moved to 130
    ['291.58', '340.00'], // 344.06
    ['874.75', '1030.00'], // 1,032.21
    ['25.42', '30.00'],
  ])('%s net → %s', (net, gross) => expect(posPrice(net, '18.0000')).toBe(gross));

  it('gives no price when it rounds to nothing (per-millilitre prices)', () => {
    expect(posPrice('0.42', '18')).toBeNull();
    expect(posPrice('0', '18')).toBeNull();
  });
});
