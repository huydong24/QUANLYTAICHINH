function collectExportOptions() {
    const includeMain = document.getElementById('export-main')?.checked ?? true;
    const includeSuspended = document.getElementById('export-suspended')?.checked ?? false;
    const format = document.getElementById('export-format')?.value || 'excel';
    const filterType = document.getElementById('export-type')?.value || 'all';
    const filterMonthEl = document.getElementById('export-month');
    const filterMonth = filterMonthEl ? filterMonthEl.value : '';
    const colEls = document.querySelectorAll('.export-col');
    const columns = {
        date: false,
        flow: false,
        category: false,
        notes: false,
        detail: false,
        amount: false
    };
    colEls.forEach(el => {
        const key = el.getAttribute('data-col');
        if (key && Object.prototype.hasOwnProperty.call(columns, key)) {
            columns[key] = el.checked;
        }
    });
    return { includeMain, includeSuspended, format, columns, filterType, filterMonth };
}

function buildExportRows(options) {
    const { includeMain, includeSuspended, filterType, filterMonth } = options;
    const rows = [];

    if (includeMain && Array.isArray(window.transactions)) {
        window.transactions.forEach(t => {
            const date = t.createdAt ? new Date(t.createdAt) : null;
            const amt = Number(t.amount) || 0;
            const isSuspended = (t.IsActive === 0 || t.IsActive === false);
            if (!includeSuspended && isSuspended) return;

            const flowType = t.FlowType || t.flowType || (amt >= 0 ? 'income' : 'outcome');
            const isIncome = flowType === 'income';
            if (filterType === 'income' && flowType !== 'income') return;
            if (filterType === 'outcome' && flowType !== 'outcome') return;
            if (filterMonth && date) {
                const [yearStr, monthStr] = filterMonth.split('-');
                const m = Number(monthStr) - 1;
                const y = Number(yearStr);
                if (date.getFullYear() !== y || date.getMonth() !== m) return;
            }

            const category = (t.Category || t.category || '').toString();
            const notes = (t.text || '').toString();
            const detail = (t.Detail || t.detail || '').toString();
            const status = (t.Status || t.status || '').toString(); // pending|approved|rejected
            // Chỉ xuất giao dịch đã duyệt
            if (status !== 'approved') return;
            const creatorRole = (t.CreatorRole || t.creatorRole || '').toString();

            const approveLabel =
                status === 'approved' ? 'Đã duyệt' :
                status === 'rejected' ? 'Từ chối' :
                status === 'pending' ? 'Chờ duyệt' :
                (status || '');

            const creatorLabel =
                creatorRole === 'cashier' ? 'Thủ quỹ' :
                creatorRole === 'director' ? 'Giám đốc' :
                creatorRole === 'employee' ? 'Nhân viên' :
                (creatorRole || '');

            rows.push({
                date: date ? date.toLocaleString('vi-VN') : '',
                flow: isIncome ? 'Thu' : 'Chi',
                category,
                notes,
                detail,
                amount: Math.abs(amt),
                approve: approveLabel,
                creator: creatorLabel,
                active: isSuspended ? 'Đình chỉ' : 'Đang hoạt động'
            });
        });
    }

    return rows;
}

function handleExport() {
    const options = collectExportOptions();
    const rows = buildExportRows(options);
    if (!rows.length) {
        alert('Không có dữ liệu để xuất.');
        return;
    }
    if (!Object.values(options.columns).some(v => v)) {
        alert('Vui lòng chọn ít nhất 1 cột để xuất.');
        return;
    }

    if (options.format === 'csv') {
        exportHistoryCSV(rows, options.columns);
    } else if (options.format === 'excel') {
        exportHistoryExcel(rows, options.columns);
    } else if (options.format === 'pdf') {
        exportHistoryPDF(rows, options.columns);
    }
    if (typeof closeExportModal === 'function') {
        closeExportModal();
    }
}

function exportHistoryCSV(rows, columns) {
    const header = [];
    if (columns.date) header.push('Ngày');
    if (columns.flow) header.push('Thu/Chi');
    if (columns.category) header.push('Danh mục');
    if (columns.notes) header.push('Ghi chú');
    if (columns.detail) header.push('Thông tin đặc thù');
    if (columns.amount) header.push('Số tiền');

    const lines = [
        header.join(',')
    ].concat(
        rows.map(r => [
            ...(columns.date ? [r.date] : []),
            ...(columns.flow ? [r.flow] : []),
            ...(columns.category ? [r.category] : []),
            ...(columns.notes ? [r.notes && r.notes.toString().replace(/"/g, '""')] : []),
            ...(columns.detail ? [r.detail && r.detail.toString().replace(/"/g, '""')] : []),
            ...(columns.amount ? [r.amount] : []),
        ].map(v => `"${v ?? ''}"`).join(','))
    );

    const csvContent = lines.join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lich-su-giao-dich.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function exportHistoryExcel(rows, columns) {
    const header = [];
    if (columns.date) header.push('Ngày');
    if (columns.flow) header.push('Thu/Chi');
    if (columns.category) header.push('Danh mục');
    if (columns.notes) header.push('Ghi chú');
    if (columns.detail) header.push('Thông tin đặc thù');
    if (columns.amount) header.push('Số tiền');

    const tableRows = rows.map(r => {
        const row = [];
        if (columns.date) row.push(r.date);
        if (columns.flow) row.push(r.flow);
        if (columns.category) row.push(r.category);
        if (columns.notes) row.push(r.notes);
        if (columns.detail) row.push(r.detail);
        // IMPORTANT: Export as raw number to avoid Excel parsing "450.000" as 450
        if (columns.amount) row.push(Number(r.amount) || 0);
        return row;
    });

    let html = '<html><head><meta charset="UTF-8"><style>';
    html += 'table, td, th { font-family: "Times New Roman", Times, serif; font-size: 12pt; }';
    html += 'td.num { mso-number-format:"0"; }';
    html += '</style></head><body>';
    html += '<table border="1"><thead><tr>';
    header.forEach(h => { html += `<th>${h}</th>`; });
    html += '</tr></thead><tbody>';
    const amountIdx = (() => {
        if (!columns.amount) return -1;
        let idx = 0;
        if (columns.date) idx++;
        if (columns.flow) idx++;
        if (columns.category) idx++;
        if (columns.notes) idx++;
        if (columns.detail) idx++;
        return idx; // amount column position
    })();
    tableRows.forEach(r => {
        html += '<tr>' + r.map((c, i) => {
            const cls = (i === amountIdx) ? ' class="num"' : '';
            return `<td${cls}>${c ?? ''}</td>`;
        }).join('') + '</tr>';
    });
    html += '</tbody></table></body></html>';

    const blob = new Blob([html], { type: 'application/vnd.ms-excel' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lich-su-giao-dich.xls';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function exportHistoryPDF(rows, columns) {
    const header = [];
    if (columns.date) header.push('Ngày');
    if (columns.flow) header.push('Thu/Chi');
    if (columns.category) header.push('Danh mục');
    if (columns.notes) header.push('Ghi chú');
    if (columns.detail) header.push('Thông tin đặc thù');
    if (columns.amount) header.push('Số tiền');

    const win = window.open('', '_blank');
    if (!win) {
        alert('Trình duyệt đã chặn cửa sổ bật lên, hãy cho phép popup để in PDF.');
        return;
    }

    win.document.write('<html><head><title>Lịch sử giao dịch</title>');
    win.document.write('<meta charset="UTF-8">');
    win.document.write('<style>body{font-family:Arial,sans-serif;font-size:12px;padding:20px;} table{border-collapse:collapse;width:100%;} th,td{border:1px solid #ccc;padding:6px;text-align:left;} th{background:#f0f0f0;}</style>');
    win.document.write('</head><body>');
    win.document.write('<h2>Lịch sử giao dịch</h2>');
    win.document.write('<table><thead><tr>');
    header.forEach(h => win.document.write(`<th>${h}</th>`));
    win.document.write('</tr></thead><tbody>');

    rows.forEach(r => {
        win.document.write('<tr>');
        if (columns.date) win.document.write(`<td>${r.date}</td>`);
        if (columns.flow) win.document.write(`<td>${r.flow}</td>`);
        if (columns.category) win.document.write(`<td>${r.category}</td>`);
        if (columns.notes) win.document.write(`<td>${r.notes}</td>`);
        if (columns.detail) win.document.write(`<td>${r.detail}</td>`);
        if (columns.amount) win.document.write(`<td>${r.amount.toLocaleString('vi-VN')}</td>`);
        
        win.document.write('</tr>');
    });

    win.document.write('</tbody></table>');
    win.document.write('</body></html>');
    win.document.close();
    win.focus();
    win.print();
}

