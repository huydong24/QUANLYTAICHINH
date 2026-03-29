let sideListExpanded = false;
let loadingCounter = 0;

function openExportModal() {
    const role = typeof window.getCurrentRole === 'function' ? window.getCurrentRole() : null;
    if (!(role === 'cashier' || role === 'director')) {
        alert('Chỉ Thủ quỹ hoặc Giám đốc mới có thể xuất lịch sử.');
        return;
    }
    const modal = document.getElementById('export-modal');
    if (modal) modal.classList.remove('hidden');
}

function closeExportModal() {
    const modal = document.getElementById('export-modal');
    if (modal) modal.classList.add('hidden');
}

function toggleSideListExpand() {
    sideListExpanded = !sideListExpanded;
    if (typeof updateSideUI === 'function') {
        updateSideUI();
    }
}

function showLoading() {
    loadingCounter += 1;
    const overlay = document.getElementById('loading-overlay');
    if (overlay) overlay.classList.remove('hidden');
}

function hideLoading() {
    loadingCounter = Math.max(loadingCounter - 1, 0);
    if (loadingCounter === 0) {
        const overlay = document.getElementById('loading-overlay');
        if (overlay) overlay.classList.add('hidden');
    }
}

function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.classList.add('toast');
    if (type === 'success') toast.classList.add('toast-success');
    else if (type === 'error') toast.classList.add('toast-error');
    else toast.classList.add('toast-info');
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.animation = 'toast-out 0.3s forwards';
        setTimeout(() => {
            if (toast.parentNode === container) {
                container.removeChild(toast);
            }
        }, 300);
    }, 2500);
}

