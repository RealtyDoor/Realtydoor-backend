// What a buyer may see of a project unit (owner, 6 Dec 2026). A unit row also carries the joint-development share (landowner /
// developer) and the builder's booking, payment and loan details: none of those are ever sent to a public page.
const BUYER_UNIT_SELECT = {
  unitNumber: true, tower: true, floorNumber: true, unitType: true, bhk: true, facing: true, carpetArea: true, builtUpArea: true, price: true,
  phase: true, cornerSite: true, plotDimensions: true, plotArea: true, roadWidth: true,
};

module.exports = { BUYER_UNIT_SELECT };
