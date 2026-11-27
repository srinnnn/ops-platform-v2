import brands from './prototype-brands.json';

// Prototype presentation fixtures only. Production passes the authorized Core brand catalog.
export const downloadCatalog = brands.map(brand=>({...brand,tools:[]}));
