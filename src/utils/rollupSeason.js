// In January people still want last year's recap.
export const defaultRollUpYear = (now = new Date()) =>
    now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();

// Homepage banner window: Nov 30 through Jan 7.
export const isRollUpSeason = (now = new Date()) => {
    const month = now.getMonth();
    const day = now.getDate();
    return (month === 10 && day >= 30) || month === 11 || (month === 0 && day <= 7);
};
