const tallyportLabel = window.wc.wcSettings.getSetting('tallyport_data', {}).title || 'UPI or bank transfer';
window.wc.wcBlocksRegistry.registerPaymentMethod({
    name: 'tallyport', label: tallyportLabel, ariaLabel: tallyportLabel,
    content: window.wp.element.createElement('p', null, 'Continue to Tallyport to pay.'),
    edit: window.wp.element.createElement('p', null, 'Tallyport hosted checkout'),
    canMakePayment: ({cartTotals}) => !cartTotals?.currency_code || cartTotals.currency_code === 'INR',
    supports: { features: ['products'] }
});
