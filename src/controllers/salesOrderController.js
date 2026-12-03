const SalesOrder = require('../models/salesOrder');
const SalesOrderItem = require('../models/salesOrderItem');
const Customer = require('../models/customer');
const Item = require('../models/item');
const ItemPrice = require('../models/itemPrice');
const Stock = require('../models/stock');
const StockDetail = require('../models/stockDetail');
const { sequelize, Route, DeliveryOrder, User, CustomerItemCode, Category, Location, Batch, BatchItem, CustomerCategoryDiscount, Vehicle, Driver, SalesPersonItem, Invoice, ReceiptInvoice, Receipt, ReceiptPayment, PaymentType } = require('../models');
const { generateDocumentNumber } = require('./documentControllerClient');
const { sendSalesOrderApprovedNotification } = require('../utils/smsService');
const { Op } = require('sequelize');

// Utility functions for discount calculations
const calculateDiscountedAmount = (qty, price, discount = 0) => {
    if (discount < 0 || discount > 100) {
        throw new Error(`Invalid discount ${discount}%. Discount must be between 0 and 100.`);
    }
    const baseAmount = qty * price;
    const discountAmount = (baseAmount * discount) / 100;
    return baseAmount - discountAmount;
};

const calculateItemTotals = (items) => {
    return items.reduce((totals, item) => {
        const discount = item.discount || 0;
        const baseAmount = item.qty * item.price;
        const discountAmount = (baseAmount * discount) / 100;
        const finalAmount = baseAmount - discountAmount;

        totals.baseAmount += baseAmount;
        totals.discountAmount += discountAmount;
        totals.finalAmount += finalAmount;

        return totals;
    }, { baseAmount: 0, discountAmount: 0, finalAmount: 0 });
};

// Create a new Sales Order with items
exports.createSalesOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const {
            isAlreadyApproved = false,
            customerId,
            orderDate,
            routeId,
            idSalesPerson,
            isDelivery = false, // Default to false if not provided
            deliveryDate,
            dispatchDate = null,
            timeSlot = null,
            deliveryAddress,
            poNumber,
            items,
            subTotal,
            isTaxInvoice,
            taxRate,
            taxAmount,
            totalAmount,
            locationId = 1,
            totalWeight,
            isMobile = false,
            source = null
        } = req.body;

        // Calculate total amount with discounts if items are provided
        let calculatedTotalAmount = totalAmount;
        if (Array.isArray(items) && items.length > 0) {
            const itemTotals = calculateItemTotals(items);
            calculatedTotalAmount = itemTotals.finalAmount;
        }
        const currentUserId = (req.user && req.user.id) || (req.body.user && req.body.user.id) || null;
        if (!currentUserId) {
            await t.rollback();
            return res.status(401).json({ error: 'Unauthorized: missing user context' });
        }

        // Enforce stock availability and per-rep product permissions for orders placed via the sales app / by sales reps
        const isMobileOrder = Boolean(isMobile || source === 'mobile');
        const userRoleName = String((req.user && req.user.role) || '').toLowerCase();
        const isSalesRepUser = Boolean(
            req.user && (
                Number(req.user.roleId) === 4 ||
                ['salesperson', 'sales_person', 'sales_rep', 'sales rep', 'bdm'].includes(userRoleName)
            )
        );
        const enforceSalesAppRules = isMobileOrder || isSalesRepUser;
        const effectiveSalesPersonId = (idSalesPerson && idSalesPerson != 0 && idSalesPerson != '0')
            ? Number(idSalesPerson)
            : (isSalesRepUser && req.user ? Number(req.user.id) : null);

        if (enforceSalesAppRules && Array.isArray(items) && items.length > 0) {
            const orderedQtyMap = new Map();
            for (const item of items) {
                const itemId = Number(item.itemId);
                const qty = Number(item.qty) || 0;
                if (!itemId || qty <= 0) {
                    await t.rollback();
                    const msg = 'Each ordered item must have a valid product and quantity greater than 0.';
                    return res.status(400).json({ success: false, message: msg, error: msg });
                }
                orderedQtyMap.set(itemId, (orderedQtyMap.get(itemId) || 0) + qty);
            }

            const orderedItemIds = Array.from(orderedQtyMap.keys());
            const itemRecords = await Item.findAll({
                where: { id: { [Op.in]: orderedItemIds } },
                attributes: ['id', 'name', 'unit'],
                transaction: t
            });
            const itemRecordMap = new Map(itemRecords.map(i => [Number(i.id), i]));

            // 1. Verify per-sales-rep product permissions
            if (effectiveSalesPersonId) {
                const repItemRules = await SalesPersonItem.findAll({
                    where: { userId: effectiveSalesPersonId },
                    attributes: ['itemId', 'isAllowed'],
                    transaction: t
                });

                if (repItemRules.length > 0) {
                    const allowedItemIdSet = new Set(
                        repItemRules.filter(r => r.isAllowed).map(r => Number(r.itemId))
                    );
                    const blockedItemIds = orderedItemIds.filter(id => !allowedItemIdSet.has(id));
                    if (blockedItemIds.length > 0) {
                        const blockedNames = blockedItemIds.map(id => itemRecordMap.get(id)?.name || `Item #${id}`);
                        const msg = `You are not permitted to sell the following product(s): ${blockedNames.join(', ')}`;
                        await t.rollback();
                        return res.status(403).json({
                            success: false,
                            message: msg,
                            error: msg,
                            blockedItemIds
                        });
                    }
                }
            }

            // 2. Verify live store stock availability (block out-of-stock & over-ordering)
            const stockWhereClause = {
                itemId: { [Op.in]: orderedItemIds },
                status: 'Active',
                storeId: { [Op.ne]: null }
            };
            if (locationId) {
                stockWhereClause.locationId = locationId;
            }

            const stocks = await Stock.findAll({
                where: stockWhereClause,
                attributes: ['itemId', 'availableQty'],
                transaction: t
            });

            const stockQtyMap = new Map();
            for (const s of stocks) {
                const itemId = Number(s.itemId);
                stockQtyMap.set(itemId, (stockQtyMap.get(itemId) || 0) + Number(s.availableQty || 0));
            }

            const stockViolations = [];
            const outOfStockItems = [];
            for (const [itemId, requestedQty] of orderedQtyMap.entries()) {
                const availableQty = Math.max(0, stockQtyMap.get(itemId) || 0);
                const itemInfo = itemRecordMap.get(itemId);
                const itemName = itemInfo ? itemInfo.name : `Item #${itemId}`;

                if (availableQty <= 0) {
                    stockViolations.push(`"${itemName}" is out of stock`);
                    outOfStockItems.push({ itemId, name: itemName, requestedQty, availableQty: 0 });
                } else if (requestedQty > availableQty) {
                    stockViolations.push(`"${itemName}" has insufficient stock (Requested: ${requestedQty}, Available: ${availableQty})`);
                    outOfStockItems.push({ itemId, name: itemName, requestedQty, availableQty });
                }
            }

            if (stockViolations.length > 0) {
                const msg = `Cannot place order: ${stockViolations.join('; ')}`;
                await t.rollback();
                return res.status(400).json({
                    success: false,
                    message: msg,
                    error: msg,
                    outOfStockItems
                });
            }
        }
        // Generate order number if not provided
        let orderNumber = await generateDocumentNumber('SO', locationId);

        // Always create as Pending, then approve if needed
        const salesOrder = await SalesOrder.create({
            orderNumber,
            customerId,
            orderDate,
            isDelivery,
            idSalesPerson: (idSalesPerson && idSalesPerson != 0 && idSalesPerson != '0') ? idSalesPerson : null,
            routeId,
            deliveryDate,
            dispatchDate,
            timeslot: timeSlot,
            deliveryAddress,
            poNumber,
            status: 'Pending',
            locationId,
            createdBy: currentUserId,
            updatedBy: currentUserId,
            subTotal,
            isTaxInvoice,
            taxRate,
            taxAmount,
            totalAmount: calculatedTotalAmount
        }, { transaction: t });
        if (Array.isArray(items)) {
            for (const item of items) {
                // Validate discount if provided
                const discount = item.discount || 0;
                try {
                    // This will throw an error if discount is invalid
                    calculateDiscountedAmount(item.qty, item.price, discount);
                } catch (error) {
                    await t.rollback();
                    return res.status(400).json({
                        success: false,
                        message: `Invalid discount for item ${item.itemId}: ${error.message}`
                    });
                }

                await SalesOrderItem.create({
                    salesOrderId: salesOrder.id,
                    itemId: item.itemId,
                    code: item.code,
                    qty: item.qty,
                    price: item.price,
                    discount: discount,
                    isTaxItem: item.isTaxItem || false,
                    freeIssueQty: item.freeIssueQty !== undefined ? item.freeIssueQty : (item.freeQty || 0),
                    discountedAmount: item.discountedAmount,
                    excludingTaxAmount: item.excludingTaxAmount,
                    total: item.total,
                    createdBy: currentUserId,
                    updatedBy: currentUserId
                }, { transaction: t });
            }
        }
        await t.commit();

        // If isAlreadyApproved, call approveOrRejectSalesOrder logic
        if (isAlreadyApproved) {
            // Call approveOrRejectSalesOrder with status 'Approved'
            req.params.id = salesOrder.id;
            req.body.status = 'Approved';
            // Use a new transaction for approval
            return exports.approveOrRejectSalesOrder(req, res);
        }

        const result = await SalesOrder.findByPk(salesOrder.id, {
            include: [
                { model: Customer },
                { model: SalesOrderItem, include: [Item] }
            ]
        });
        res.status(201).json(result);
    } catch (error) {
        await t.rollback();
        res.status(400).json({ error: error.message });
    }
};

// List all Sales Orders (supports pagination & filtering)
exports.getAllSalesOrders = async (req, res) => {
    try {
        const {
            page,
            limit,
            search,
            customerId,
            salesPersonId,
            routeId,
            isTaxInvoice,
            paymentTypeId,
            createdBy,
            status,
            deliveryOrderStatus,
            startDate,
            endDate,
            orderStartDate,
            orderEndDate,
            fromDate,
            toDate,
        } = req.query;

        // ── Pagination ────────────────────────────────────────────────────────
        const pageNum = Math.max(1, parseInt(page) || 1);
        const hasLimit = limit !== undefined && limit !== null && limit !== '' && !isNaN(parseInt(limit));
        const parsedLimit = hasLimit ? parseInt(limit) : 0;
        const usePagination = parsedLimit > 0;
        const limitNum = usePagination ? Math.min(50000, parsedLimit) : 0;

        // ── Where clause ──────────────────────────────────────────────────────
        const whereClause = {};

        if (req.query.locationId) {
            whereClause.locationId = req.query.locationId;
        }

        if (status && status !== 'ALL') {
            whereClause.status = status;
        }

        if (createdBy) {
            whereClause.createdBy = createdBy;
        }

        // Customer filter
        if (customerId && customerId !== 'ALL') {
            whereClause.customerId = customerId;
        }

        // Order date range filter
        const sDate = startDate || orderStartDate || fromDate;
        const eDate = endDate || orderEndDate || toDate;

        const parseDateBoundary = (val, isEnd = false) => {
            if (!val) return null;
            const str = String(val).trim();
            const ymdMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
            if (ymdMatch) {
                return isEnd ? `${ymdMatch[1]} 23:59:59` : `${ymdMatch[1]} 00:00:00`;
            }
            const d = new Date(str);
            if (!isNaN(d.getTime())) {
                if (isEnd) {
                    d.setHours(23, 59, 59, 999);
                } else {
                    d.setHours(0, 0, 0, 0);
                }
                return d;
            }
            return str;
        };

        if (sDate && eDate) {
            whereClause.orderDate = {
                [Op.between]: [parseDateBoundary(sDate, false), parseDateBoundary(eDate, true)]
            };
        } else if (sDate) {
            whereClause.orderDate = {
                [Op.gte]: parseDateBoundary(sDate, false)
            };
        } else if (eDate) {
            whereClause.orderDate = {
                [Op.lte]: parseDateBoundary(eDate, true)
            };
        }

        // Route filter (checks SalesOrder.routeId or Customer.routeId)
        const andConditions = [];

        if (routeId && routeId !== 'ALL') {
            const routeObj = await Route.findByPk(routeId);
            const customerIdsFromRouteJson = Array.isArray(routeObj?.customerIds) ? routeObj.customerIds : [];

            const matchingCustomersByRoute = await Customer.findAll({
                where: { routeId: routeId },
                attributes: ['id'],
                raw: true
            });
            const customerIdsByRouteField = matchingCustomersByRoute.map(c => c.id);

            const allCustomerIdsForRoute = [...new Set([...customerIdsFromRouteJson, ...customerIdsByRouteField])].map(id => Number(id));

            andConditions.push({
                [Op.or]: [
                    { routeId: routeId },
                    ...(allCustomerIdsForRoute.length > 0 ? [{ customerId: { [Op.in]: allCustomerIdsForRoute } }] : [])
                ]
            });
        }

        // SalesPerson filter
        const salesPersonInclude = {
            model: User,
            as: 'SalesPerson',
            attributes: ['id', 'fullName', 'mobile'],
            ...(salesPersonId && salesPersonId !== 'ALL'
                ? { where: { id: salesPersonId }, required: true }
                : {})
        };

        // isTaxInvoice filter
        if (isTaxInvoice === 'TAX') {
            whereClause.isTaxInvoice = true;
        } else if (isTaxInvoice === 'REGULAR') {
            whereClause.isTaxInvoice = false;
        }

        // Receipt Payment Type filter (via Invoice -> ReceiptInvoice -> Receipt -> ReceiptPayment)
        if (paymentTypeId && paymentTypeId !== 'ALL') {
            const isUnpaidFilter = String(paymentTypeId).toUpperCase() === 'UNPAID';
            const parsedPaymentTypeId = !isUnpaidFilter ? Number(paymentTypeId) : null;

            const rpWhere = {
                [Op.and]: [
                    { [Op.or]: [{ isCancelled: false }, { isCancelled: null }] },
                    { [Op.or]: [{ isReturned: false }, { isReturned: null }] },
                    { [Op.or]: [{ status: { [Op.notIn]: ['CANCELLED', 'RETURNED'] } }, { status: null }] },
                ],
                paymentAmount: { [Op.gt]: 0 },
                ...(parsedPaymentTypeId && !isNaN(parsedPaymentTypeId) ? { paymentTypeId: parsedPaymentTypeId } : {}),
            };

            const matchingReceiptPayments = await ReceiptPayment.findAll({
                where: rpWhere,
                attributes: ['receiptId'],
                raw: true,
            });
            const candidateReceiptIds = [...new Set(matchingReceiptPayments.map(rp => rp.receiptId).filter(Boolean))];

            let matchedSalesOrderIds = [];
            if (candidateReceiptIds.length > 0) {
                const activeReceipts = await Receipt.findAll({
                    where: {
                        id: { [Op.in]: candidateReceiptIds },
                        [Op.or]: [{ isActive: true }, { isActive: null }],
                        ...(req.query.locationId ? { locationId: req.query.locationId } : {}),
                    },
                    attributes: ['id'],
                    raw: true,
                });
                const activeReceiptIds = activeReceipts.map(r => r.id);

                if (activeReceiptIds.length > 0) {
                    const receiptInvoices = await ReceiptInvoice.findAll({
                        where: {
                            receiptId: { [Op.in]: activeReceiptIds },
                            paidAmount: { [Op.gt]: 0 },
                            [Op.or]: [{ isActive: true }, { isActive: null }],
                        },
                        attributes: ['invoiceId'],
                        raw: true,
                    });
                    const invoiceIds = [...new Set(receiptInvoices.map(ri => ri.invoiceId).filter(Boolean))];

                    if (invoiceIds.length > 0) {
                        const invoices = await Invoice.findAll({
                            where: {
                                id: { [Op.in]: invoiceIds },
                                [Op.or]: [{ status: { [Op.ne]: 'Cancelled' } }, { status: null }],
                            },
                            attributes: ['id', 'salesOrderId', 'deliveryOrderId'],
                            include: [
                                {
                                    model: DeliveryOrder,
                                    attributes: ['id', 'salesOrderId'],
                                    required: false,
                                },
                            ],
                        });

                        const soIdSet = new Set();
                        invoices.forEach(inv => {
                            const soId = inv.salesOrderId || inv.DeliveryOrder?.salesOrderId;
                            if (soId) soIdSet.add(Number(soId));
                        });
                        matchedSalesOrderIds = Array.from(soIdSet);
                    }
                }
            }

            if (isUnpaidFilter) {
                if (matchedSalesOrderIds.length > 0) {
                    andConditions.push({ id: { [Op.notIn]: matchedSalesOrderIds } });
                }
            } else {
                if (matchedSalesOrderIds.length > 0) {
                    andConditions.push({ id: { [Op.in]: matchedSalesOrderIds } });
                } else {
                    andConditions.push({ id: -1 });
                }
            }
        }

        // Search filter (order number or customer name)
        if (search) {
            // Pre-fetch customer IDs matching the search name
            // This avoids complex joins and allows subQuery: true to work reliably with pagination
            const matchingCustomers = await Customer.findAll({
                where: { name: { [Op.like]: `%${search}%` } },
                attributes: ['id'],
                raw: true
            });
            const customerIdsByName = matchingCustomers.map(c => c.id);

            andConditions.push({
                [Op.or]: [
                    { orderNumber: { [Op.like]: `%${search}%` } },
                    { customerId: { [Op.in]: customerIdsByName } }
                ]
            });
        }

        if (andConditions.length > 0) {
            whereClause[Op.and] = andConditions;
        }

        // ── Query ─────────────────────────────────────────────────────────────
        // Delivery Order Status filter (JOIN on DeliveryOrder)
        const deliveryOrderInclude = deliveryOrderStatus && deliveryOrderStatus !== 'ALL'
            ? {
                model: DeliveryOrder,
                as: 'DeliveryOrders',
                attributes: ['id', 'status'],
                where: { status: deliveryOrderStatus },
                required: true,
            }
            : {
                model: DeliveryOrder,
                as: 'DeliveryOrders',
                attributes: ['id', 'status'],
                required: false,
            };

        const queryOptions = {
            where: whereClause,
            include: [
                { model: Customer },
                { model: Route, as: 'Route', attributes: ['id', 'routeName'], required: false },
                salesPersonInclude,
                { model: SalesOrderItem, include: [Item] },
                deliveryOrderInclude,
            ],
            order: [['createdAt', 'DESC']],
            distinct: true,
        };

        if (usePagination) {
            queryOptions.limit = limitNum;
            queryOptions.offset = (pageNum - 1) * limitNum;
        }

        const { count, rows: orders } = await SalesOrder.findAndCountAll(queryOptions);

        // ── Collect creator user info ─────────────────────────────────────────
        const userIds = [...new Set(orders.map(so => so.createdBy).filter(Boolean))];
        const users = userIds.length > 0 ? await User.findAll({
            where: { id: userIds },
            attributes: ['id', 'username', 'fullName']
        }) : [];
        const userMap = {};
        users.forEach(u => { userMap[u.id] = { username: u.username, fullName: u.fullName }; });

        // ── Batch fetch CustomerItemCodes to avoid N*M queries ───────────────
        const customerIdsToFetch = new Set();
        const itemIdsToFetch = new Set();
        const ordersWithoutDOs = [];

        orders.forEach(order => {
            if (order.customerId) customerIdsToFetch.add(order.customerId);
            if (order.Customer?.parentId) customerIdsToFetch.add(order.Customer.parentId);
            (order.SalesOrderItems || []).forEach(item => {
                if (item.itemId) itemIdsToFetch.add(item.itemId);
            });
            if (!order.DeliveryOrders || order.DeliveryOrders.length === 0) {
                ordersWithoutDOs.push(order.id);
            }
        });

        const customerCodeMap = new Map();
        if (customerIdsToFetch.size > 0 && itemIdsToFetch.size > 0) {
            const customerCodes = await CustomerItemCode.findAll({
                where: {
                    customerId: { [Op.in]: Array.from(customerIdsToFetch) },
                    itemId: { [Op.in]: Array.from(itemIdsToFetch) },
                    isActive: true,
                    ...(req.query.locationId ? { locationId: req.query.locationId } : {})
                },
                attributes: ['id', 'code', 'customerId', 'itemId', 'locationId']
            });
            customerCodes.forEach(cic => {
                customerCodeMap.set(`${cic.customerId}_${cic.itemId}`, cic);
            });
        }

        // ── Batch fetch missing DeliveryOrders ────────────────────────────────
        const doMap = new Map();
        const allDoIds = new Set();
        orders.forEach(order => {
            (order.DeliveryOrders || []).forEach(d => {
                if (d.id) allDoIds.add(d.id);
            });
        });
        if (ordersWithoutDOs.length > 0) {
            const batchDOs = await DeliveryOrder.findAll({
                where: { salesOrderId: { [Op.in]: ordersWithoutDOs } },
                attributes: ['id', 'salesOrderId', 'status']
            });
            batchDOs.forEach(d => {
                if (d.id) allDoIds.add(d.id);
                if (!doMap.has(d.salesOrderId)) {
                    doMap.set(d.salesOrderId, d.status);
                }
            });
        }

        // ── Batch fetch Invoice + Receipt Payment Type breakdown per SalesOrder ─
        const orderPaymentMap = new Map();
        const orderIds = orders.map(o => o.id);
        if (orderIds.length > 0) {
            const invoiceOrConditions = [{ salesOrderId: { [Op.in]: orderIds } }];
            if (allDoIds.size > 0) {
                invoiceOrConditions.push({ deliveryOrderId: { [Op.in]: Array.from(allDoIds) } });
            }

            const linkedInvoices = await Invoice.findAll({
                where: {
                    [Op.or]: invoiceOrConditions,
                    [Op.and]: [
                        { [Op.or]: [{ status: { [Op.ne]: 'Cancelled' } }, { status: null }] },
                    ],
                },
                attributes: ['id', 'invoiceNumber', 'salesOrderId', 'deliveryOrderId', 'total', 'paidAmount', 'setoffAmount', 'status'],
                include: [
                    {
                        model: DeliveryOrder,
                        attributes: ['id', 'salesOrderId'],
                        required: false,
                    },
                    {
                        model: ReceiptInvoice,
                        as: 'ReceiptInvoices',
                        required: false,
                        where: { [Op.or]: [{ isActive: true }, { isActive: null }] },
                        attributes: ['id', 'receiptId', 'invoiceId', 'invoiceAmount', 'paidAmount', 'balanceAmount', 'isActive'],
                        include: [
                            {
                                model: Receipt,
                                as: 'receipt',
                                required: false,
                                where: { [Op.or]: [{ isActive: true }, { isActive: null }] },
                                attributes: ['id', 'receiptNo', 'receiptDate', 'totalPaid', 'totalReturnAmount', 'totalCreditNoteAmount', 'isActive'],
                                include: [
                                    {
                                        model: ReceiptPayment,
                                        as: 'payments',
                                        required: false,
                                        attributes: ['id', 'paymentTypeId', 'paymentAmount', 'status', 'isCancelled', 'isReturned'],
                                        include: [
                                            {
                                                model: PaymentType,
                                                attributes: ['id', 'paymentTypeName'],
                                                required: false,
                                            },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            });

            for (const inv of linkedInvoices) {
                const soId = Number(inv.salesOrderId || inv.DeliveryOrder?.salesOrderId);
                if (!soId) continue;

                if (!orderPaymentMap.has(soId)) {
                    orderPaymentMap.set(soId, {
                        invoiceNumbers: new Set(),
                        invoicedAmount: 0,
                        setoffAmount: 0,
                        allocatedPaidTotal: 0,
                        byType: new Map(), // paymentTypeId -> { paymentTypeId, paymentTypeName, amount, receiptNumbers: Set }
                    });
                }
                const entry = orderPaymentMap.get(soId);
                if (inv.invoiceNumber) entry.invoiceNumbers.add(inv.invoiceNumber);
                entry.invoicedAmount += Number(inv.total) || 0;
                entry.setoffAmount += Number(inv.setoffAmount) || 0;

                const receiptInvoices = inv.ReceiptInvoices || [];
                for (const ri of receiptInvoices) {
                    if (ri.isActive === false) continue;
                    const receipt = ri.receipt;
                    if (!receipt || receipt.isActive === false) continue;

                    const validPayments = (receipt.payments || []).filter(
                        p => !p.isCancelled && !p.isReturned && p.status !== 'CANCELLED' && p.status !== 'RETURNED'
                    );
                    if (validPayments.length === 0) continue;

                    const validPaymentsSum = validPayments.reduce((s, p) => s + (Number(p.paymentAmount) || 0), 0);
                    if (validPaymentsSum <= 0) continue;

                    const returnAmt = Number(receipt.totalReturnAmount) || 0;
                    const creditNoteAmt = Number(receipt.totalCreditNoteAmount) || 0;
                    const totalSettlement = validPaymentsSum + returnAmt + creditNoteAmt;
                    const riPaid = Number(ri.paidAmount) || 0;
                    const paidPortion = totalSettlement > 0 ? riPaid * (validPaymentsSum / totalSettlement) : 0;

                    for (const p of validPayments) {
                        const pAmt = Number(p.paymentAmount) || 0;
                        if (pAmt <= 0) continue;
                        const allocated = paidPortion * (pAmt / validPaymentsSum);
                        const ptId = Number(p.paymentTypeId) || 0;
                        const ptName = p.PaymentType?.paymentTypeName || `Payment Type #${ptId}`;

                        if (!entry.byType.has(ptId)) {
                            entry.byType.set(ptId, {
                                paymentTypeId: ptId,
                                paymentTypeName: ptName,
                                amount: 0,
                                receiptNumbers: new Set(),
                            });
                        }
                        const typeRec = entry.byType.get(ptId);
                        typeRec.amount += allocated;
                        if (receipt.receiptNo) typeRec.receiptNumbers.add(receipt.receiptNo);
                        entry.allocatedPaidTotal += allocated;
                    }
                }
            }
        }

        // ── Enrich each order with DO status + CustomerItemCode + Payment Types ─
        const transformedSalesOrders = [];

        for (const order of orders) {
            const preloadedDOs = order.DeliveryOrders || [];
            const doStatus = preloadedDOs.length > 0
                ? (preloadedDOs[0].status || preloadedDOs[0].dataValues?.status)
                : (doMap.get(order.id) || null);
            order.dataValues.deliveryOrderStatus = doStatus;

            const soData = order.toJSON();
            const user = userMap[soData.createdBy];
            soData.createdUserName = user ? user.username : null;
            soData.createdUserFullName = user ? user.fullName : null;
            soData.deliveryOrderStatus = doStatus;

            // Attach receipt payment type breakdown
            const payInfo = orderPaymentMap.get(Number(order.id));
            const orderTotal = Number(soData.totalAmount) || 0;
            if (payInfo) {
                const breakdown = Array.from(payInfo.byType.values()).map(t => ({
                    paymentTypeId: t.paymentTypeId,
                    paymentTypeName: t.paymentTypeName,
                    amount: Number(t.amount.toFixed(2)),
                    receiptCount: t.receiptNumbers.size,
                    receiptNumbers: Array.from(t.receiptNumbers),
                }));
                const paidAmt = Number(payInfo.allocatedPaidTotal.toFixed(2));
                const setoffAmt = Number(payInfo.setoffAmount.toFixed(2));
                const invoicedAmt = Number(payInfo.invoicedAmount.toFixed(2));
                const referenceTotal = invoicedAmt > 0 ? invoicedAmt : orderTotal;
                const balanceAmt = Number(Math.max(0, referenceTotal - paidAmt - setoffAmt).toFixed(2));

                soData.paymentBreakdown = breakdown;
                soData.paymentTypes = breakdown.map(b => b.paymentTypeName);
                soData.paymentTypeIds = breakdown.map(b => b.paymentTypeId);
                soData.paidAmount = paidAmt;
                soData.setoffAmount = setoffAmt;
                soData.invoicedAmount = invoicedAmt;
                soData.balanceAmount = balanceAmt;
                soData.invoiceNumbers = Array.from(payInfo.invoiceNumbers);
                soData.paymentStatus = (paidAmt + setoffAmt >= referenceTotal - 0.01 && referenceTotal > 0)
                    ? 'Paid'
                    : (paidAmt + setoffAmt > 0 ? 'Partially Paid' : 'Unpaid');
            } else {
                soData.paymentBreakdown = [];
                soData.paymentTypes = [];
                soData.paymentTypeIds = [];
                soData.paidAmount = 0;
                soData.setoffAmount = 0;
                soData.invoicedAmount = 0;
                soData.balanceAmount = Number(orderTotal.toFixed(2));
                soData.invoiceNumbers = [];
                soData.paymentStatus = 'Unpaid';
            }

            // Enhance items with pre-fetched CustomerItemCode
            if (soData.SalesOrderItems && soData.SalesOrderItems.length > 0) {
                const enhancedItems = [];
                for (const orderItem of soData.SalesOrderItems) {
                    const customerItemCode = customerCodeMap.get(`${soData.customerId}_${orderItem.itemId}`) || null;
                    let parentCustomerItemCode = null;
                    if (!customerItemCode && soData.Customer?.parentId) {
                        parentCustomerItemCode = customerCodeMap.get(`${soData.Customer.parentId}_${orderItem.itemId}`) || null;
                    }
                    enhancedItems.push({
                        ...orderItem,
                        customerItemCode: customerItemCode
                            ? { id: customerItemCode.id, code: customerItemCode.code, customerId: customerItemCode.customerId, itemId: customerItemCode.itemId, locationId: customerItemCode.locationId, isFromParent: false }
                            : parentCustomerItemCode
                                ? { id: parentCustomerItemCode.id, code: parentCustomerItemCode.code, customerId: parentCustomerItemCode.customerId, itemId: parentCustomerItemCode.itemId, locationId: parentCustomerItemCode.locationId, isFromParent: true }
                                : null
                    });
                }
                soData.SalesOrderItems = enhancedItems;
            }
            transformedSalesOrders.push(soData);
        }

        const totalPages = usePagination ? Math.ceil(count / limitNum) : 1;

        // ── Calculate Summary Stats ───────────────────────────────────────────
        let allFilteredOrders;
        if (!usePagination) {
            allFilteredOrders = orders;
        } else {
            const allQueryOptions = {
                where: whereClause,
                include: [
                    { model: Customer, attributes: [] },
                    {
                        model: User,
                        as: 'SalesPerson',
                        attributes: [],
                        ...(salesPersonId && salesPersonId !== 'ALL'
                            ? { where: { id: salesPersonId }, required: true }
                            : {})
                    },
                    deliveryOrderInclude,
                ],
                attributes: ['id', 'status', 'totalAmount'],
                distinct: true,
            };
            allFilteredOrders = await SalesOrder.findAll(allQueryOptions);
        }

        let totalAmountSummary = 0;
        let totalApprovedCount = 0;
        let totalApprovedAmount = 0;
        let totalPendingCount = 0;
        let totalPendingAmount = 0;
        let totalDeliveredCount = 0;
        let totalDeliveredAmount = 0;

        for (const o of allFilteredOrders) {
            const amt = Number(o.totalAmount) || 0;
            totalAmountSummary += amt;
            if (o.status === 'Approved') {
                totalApprovedCount++;
                totalApprovedAmount += amt;
            } else if (o.status === 'Pending') {
                totalPendingCount++;
                totalPendingAmount += amt;
            }

            const dos = o.DeliveryOrders || [];
            const isDelivered = dos.some(d => (d.status || d.dataValues?.status) === 'Delivered')
                || o.deliveryOrderStatus === 'Delivered'
                || (o.dataValues && o.dataValues.deliveryOrderStatus === 'Delivered');
            if (isDelivered) {
                totalDeliveredCount++;
                totalDeliveredAmount += amt;
            }
        }

        res.json({
            data: transformedSalesOrders,
            pagination: {
                page: usePagination ? pageNum : 1,
                limit: usePagination ? limitNum : count,
                total: count,
                totalPages,
                hasNextPage: usePagination ? pageNum < totalPages : false,
                hasPrevPage: usePagination ? pageNum > 1 : false,
            },
            summary: {
                totalAmount: totalAmountSummary,
                totalApprovedCount,
                totalApprovedAmount,
                totalPendingCount,
                totalPendingAmount,
                totalDeliveredCount,
                totalDeliveredAmount
            }
        });
    } catch (error) {
        console.error('getAllSalesOrders error:', error);
        res.status(500).json({ error: error.message });
    }
};

// Get a single Sales Order by ID with CustomerItemCode information
exports.getSalesOrderById = async (req, res) => {
    try {
        const order = await SalesOrder.findByPk(req.params.id, {
            include: [
                { model: Customer },
                { model: SalesOrderItem, include: [Item] }
            ]
        });
        if (!order) return res.status(404).json({ error: 'Sales Order not found' });

        // Enhance order with CustomerItemCode information
        if (order.SalesOrderItems && order.SalesOrderItems.length > 0) {
            const enhancedItems = [];

            for (const orderItem of order.SalesOrderItems) {
                // Find customer item code for this item and customer
                const customerItemCode = await CustomerItemCode.findOne({
                    where: {
                        customerId: order.customerId,
                        itemId: orderItem.itemId,
                        isActive: true
                    },
                    attributes: ['id', 'code', 'customerId', 'itemId', 'locationId']
                });

                // If no direct customer item code found, check parent customer
                let parentCustomerItemCode = null;
                if (!customerItemCode && order.Customer && order.Customer.parentId) {
                    parentCustomerItemCode = await CustomerItemCode.findOne({
                        where: {
                            customerId: order.Customer.parentId,
                            itemId: orderItem.itemId,
                            isActive: true
                        },
                        attributes: ['id', 'code', 'customerId', 'itemId', 'locationId']
                    });
                }

                // Create enhanced item object
                const enhancedItem = {
                    ...orderItem.toJSON(),
                    customerItemCode: customerItemCode ? {
                        id: customerItemCode.id,
                        code: customerItemCode.code,
                        customerId: customerItemCode.customerId,
                        itemId: customerItemCode.itemId,
                        locationId: customerItemCode.locationId,
                        isFromParent: false
                    } : parentCustomerItemCode ? {
                        id: parentCustomerItemCode.id,
                        code: parentCustomerItemCode.code,
                        customerId: parentCustomerItemCode.customerId,
                        itemId: parentCustomerItemCode.itemId,
                        locationId: parentCustomerItemCode.locationId,
                        isFromParent: true
                    } : null
                };

                enhancedItems.push(enhancedItem);
            }

            // Replace the original items with enhanced items
            const orderResponse = order.toJSON();
            orderResponse.SalesOrderItems = enhancedItems;

            res.json(orderResponse);
        } else {
            res.json(order);
        }
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};


exports.getSalesOrdersByCustomerId = async (req, res) => {
    try {
        const orders = await SalesOrder.findAll({
            where: { customerId: req.params.customerId },
            include: [
                { model: Customer },
                { model: SalesOrderItem, include: [Item] }
            ], order: [['createdAt', 'DESC']]
        });
        if (!orders) return res.status(404).json({ error: 'Sales Order not found' });

        // Enhanced orders with CustomerItemCode and delivery status
        const enhancedOrders = [];

        for (const order of orders) {
            // Get delivery order status
            const deliveryOrders = await DeliveryOrder.findAll({ where: { salesOrderId: order.id } });
            const deliveryOrderStatus = deliveryOrders && deliveryOrders.length > 0
                ? deliveryOrders[0].status
                : null;

            // Enhance items with CustomerItemCode information
            let enhancedItems = [];
            if (order.SalesOrderItems && order.SalesOrderItems.length > 0) {
                for (const orderItem of order.SalesOrderItems) {
                    // Find customer item code for this item and customer
                    const customerItemCode = await CustomerItemCode.findOne({
                        where: {
                            customerId: order.customerId,
                            itemId: orderItem.itemId,
                            isActive: true
                        },
                        attributes: ['id', 'code', 'customerId', 'itemId', 'locationId']
                    });

                    // If no direct customer item code found, check parent customer
                    let parentCustomerItemCode = null;
                    if (!customerItemCode && order.Customer && order.Customer.parentId) {
                        parentCustomerItemCode = await CustomerItemCode.findOne({
                            where: {
                                customerId: order.Customer.parentId,
                                itemId: orderItem.itemId,
                                isActive: true
                            },
                            attributes: ['id', 'code', 'customerId', 'itemId', 'locationId']
                        });
                    }

                    // Create enhanced item object
                    const enhancedItem = {
                        ...orderItem.toJSON(),
                        customerItemCode: customerItemCode ? {
                            id: customerItemCode.id,
                            code: customerItemCode.code,
                            customerId: customerItemCode.customerId,
                            itemId: customerItemCode.itemId,
                            locationId: customerItemCode.locationId,
                            isFromParent: false
                        } : parentCustomerItemCode ? {
                            id: parentCustomerItemCode.id,
                            code: parentCustomerItemCode.code,
                            customerId: parentCustomerItemCode.customerId,
                            itemId: parentCustomerItemCode.itemId,
                            locationId: parentCustomerItemCode.locationId,
                            isFromParent: true
                        } : null
                    };

                    enhancedItems.push(enhancedItem);
                }
            }

            // Create enhanced order object
            const enhancedOrder = {
                ...order.toJSON(),
                deliveryOrderStatus,
                SalesOrderItems: enhancedItems
            };

            enhancedOrders.push(enhancedOrder);
        }

        res.json(enhancedOrders);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};


// Update a Sales Order (only if Pending)
exports.updateSalesOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const data = req.body;
        const salesOrder = await SalesOrder.findByPk(req.params.id, { transaction: t });
        if (!salesOrder) {
            await t.rollback();
            return res.status(404).json({ error: 'Sales order not found' });
        }
        const currentUserId = (req.user && req.user.id) || (req.body.user && req.body.user.id) || null;
        if (!currentUserId) {
            await t.rollback();
            return res.status(401).json({ error: 'Unauthorized: missing user context' });
        }

        // Update main sales order fields (excluding items)
        const {
            items,
            customerId,
            orderDate,
            isDelivery,
            idSalesPerson,
            routeId,
            deliveryDate,
            dispatchDate,
            timeSlot,
            deliveryAddress,
            poNumber,
            subTotal,
            isTaxInvoice,
            taxRate,
            taxAmount,
            totalAmount,
            locationId,
            totalWeight
        } = data;

        // Calculate total amount with discounts if items are provided
        let calculatedTotalAmount = totalAmount;
        if (Array.isArray(items) && items.length > 0) {
            const itemTotals = calculateItemTotals(items);
            calculatedTotalAmount = itemTotals.finalAmount;
        }

        const updatedOrderFields = {
            customerId,
            orderDate,
            isDelivery,
            idSalesPerson: (idSalesPerson && idSalesPerson != 0 && idSalesPerson != '0') ? idSalesPerson : null,
            routeId,
            deliveryDate,
            dispatchDate,
            timeslot: timeSlot,
            deliveryAddress,
            poNumber,
            subTotal,
            isTaxInvoice,
            taxRate,
            taxAmount,
            totalAmount: calculatedTotalAmount,
            locationId,
            totalWeight
        };

        await salesOrder.update({ ...updatedOrderFields, updatedBy: currentUserId }, { transaction: t });

        // If items are provided, update them
        if (Array.isArray(items)) {
            // Delete existing items
            await SalesOrderItem.destroy({ where: { salesOrderId: salesOrder.id }, transaction: t });
            // Insert new items
            for (const item of items) {
                // Validate discount if provided
                const discount = item.discount || 0;
                try {
                    // This will throw an error if discount is invalid
                    calculateDiscountedAmount(item.qty, item.price, discount);
                } catch (error) {
                    await t.rollback();
                    return res.status(400).json({
                        success: false,
                        message: `Invalid discount for item ${item.itemId}: ${error.message}`
                    });
                }

                await SalesOrderItem.create({
                    salesOrderId: salesOrder.id,
                    itemId: item.itemId,
                    code: item.code,
                    qty: item.qty,
                    price: item.price,
                    discount: discount,
                    isTaxItem: item.isTaxItem || false,
                    freeIssueQty: item.freeIssueQty !== undefined ? item.freeIssueQty : (item.freeQty || 0),
                    discountedAmount: item.discountedAmount,
                    excludingTaxAmount: item.excludingTaxAmount,
                    total: item.total,
                    createdBy: currentUserId,
                    updatedBy: currentUserId
                }, { transaction: t });
            }
        }

        await t.commit();
        // Return updated order with items
        const result = await SalesOrder.findByPk(salesOrder.id, {
            include: [
                { model: Customer },
                { model: SalesOrderItem, include: [Item] }
            ]
        });
        res.json(result);
    } catch (error) {
        await t.rollback();
        res.status(400).json({ error: error.message });
    }
};

// Delete a Sales Order (only if Pending)
exports.deleteSalesOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const order = await SalesOrder.findByPk(req.params.id, { transaction: t });
        if (!order) {
            await t.rollback();
            return res.status(404).json({ error: 'Sales Order not found' });
        }
        if (order.status !== 'Pending') {
            await t.rollback();
            return res.status(400).json({ error: 'Only Pending Sales Order can be deleted' });
        }
        await SalesOrderItem.destroy({ where: { salesOrderId: order.id }, transaction: t });
        await order.destroy({ transaction: t });
        await t.commit();
        res.json({ message: 'Sales Order deleted' });
    } catch (error) {
        await t.rollback();
        res.status(400).json({ error: error.message });
    }
};

// Approve or reject a Sales Order
exports.approveOrRejectSalesOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const { status, locationId } = req.body; // status: 'Approved' or 'Rejected'
        const currentUserId = (req.user && req.user.id) || (req.body.user && req.body.user.id) || null;
        if (!['Approved', 'Rejected'].includes(status)) {
            await t.rollback();
            return res.status(400).json({ error: 'Invalid status. Must be Approved or Rejected.' });
        }
        const order = await SalesOrder.findByPk(req.params.id, { include: [SalesOrderItem, Customer], transaction: t });
        if (!order) {
            await t.rollback();
            return res.status(404).json({ error: 'Sales Order not found' });
        }
        await order.update({ status }, { transaction: t });
        if (status === 'Approved') {
            // Auto-create Delivery Order (DO) with same items
            let doNumber = await generateDocumentNumber('DO', locationId);
            const DeliveryOrder = require('../models/deliveryOrder');
            const DeliveryOrderItem = require('../models/deliveryOrderItem');

            const route = order.routeId ? await Route.findByPk(order.routeId, { attributes: ['id', 'driverId', 'vehicleId'], transaction: t }) : null;

            let validVehicleId = null;
            if (route?.vehicleId && route.vehicleId !== 0) {
                const vehicleExists = await Vehicle.findByPk(route.vehicleId, { transaction: t });
                if (vehicleExists) {
                    validVehicleId = route.vehicleId;
                }
            }

            let validDriverId = null;
            if (route?.driverId && route.driverId !== 0) {
                const driverExists = await Driver.findByPk(route.driverId, { transaction: t });
                if (driverExists) {
                    validDriverId = route.driverId;
                }
            }

            const deliveryOrder = await DeliveryOrder.create({
                doNumber,
                salesOrderId: order.id,
                customerId: order.customerId,
                isDelivery: order.isDelivery,
                orderDate: new Date(), // order.orderDate,
                routeId: route?.id || null,
                driverId: validDriverId,
                vehicleId: validVehicleId,
                dispatchDate: order.deliveryDate,
                deliveryAddress: order.deliveryAddress,
                totalWeight: order.totalWeight,
                totalAmount: order.totalAmount,
                status: 'Pending',
                locationId,
                createdBy: currentUserId,
                updatedBy: currentUserId
            }, { transaction: t });
            for (const soItem of order.SalesOrderItems) {
                await DeliveryOrderItem.create({
                    deliveryOrderId: deliveryOrder.id,
                    itemId: soItem.itemId,
                    qty: soItem.qty,
                    freeQty: soItem.freeIssueQty !== undefined ? soItem.freeIssueQty : (soItem.freeQty || 0)
                }, { transaction: t });
            }

            // Send SMS notification if customer has contact number
            if (order.Customer && order.Customer.contactNumber) {
                try {
                    const smsResult = await sendSalesOrderApprovedNotification(
                        order.Customer.contactNumber,
                        order.orderNumber
                    );

                    if (smsResult.success) {
                        console.log(`SMS notification sent successfully to customer ${order.customerId} for order ${order.orderNumber}`);
                    } else {
                        console.error(`Failed to send SMS notification to customer ${order.customerId}:`, smsResult.error);
                    }
                } catch (smsError) {
                    // Log SMS error but don't fail the entire transaction
                    console.error(`SMS service error for customer ${order.customerId}:`, smsError.message);
                }
            }
        }
        await t.commit();
        res.json({ message: `Sales Order ${status.toLowerCase()}`, order });
    } catch (error) {
        await t.rollback();
        res.status(400).json({ error: error.message });
    }
};

// Cancel an Approved Sales Order
exports.cancelSalesOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const order = await SalesOrder.findByPk(req.params.id, { transaction: t });
        if (!order) {
            await t.rollback();
            return res.status(404).json({ error: 'Sales Order not found' });
        }

        if (order.status === 'Cancelled') {
            await t.rollback();
            return res.status(400).json({ error: 'Sales Order is already cancelled' });
        }

        const DeliveryOrder = require('../models/deliveryOrder');
        const DeliveryOrderItem = require('../models/deliveryOrderItem');

        const deliveryOrders = await DeliveryOrder.findAll({ where: { salesOrderId: order.id }, transaction: t });

        // Loop through all DOs for this SO. If any DO has progress beyond "Pending" or "Rejected", we can't cancel.
        const uncancelableStatuses = ['Approved', 'Scheduled', 'In Transit', 'Dispatched', 'Finalized', 'Delivered'];

        for (const doRecord of deliveryOrders) {
            if (uncancelableStatuses.includes(doRecord.status)) {
                await t.rollback();
                return res.status(400).json({ error: "Cannot cancel Sales Order because the associated Delivery Order is already Approved or processed." });
            }
        }

        const currentUserId = (req.user && req.user.id) || (req.body && req.body.user && req.body.user.id) || null;
        const { cancelReason } = req.body || {};
        await order.update({ status: 'Cancelled', cancelReason: cancelReason || null, updatedBy: currentUserId }, { transaction: t });

        // If there are any Pending Delivery Orders, destroy them
        for (const doRecord of deliveryOrders) {
            if (doRecord.status === 'Pending') {
                await DeliveryOrderItem.destroy({ where: { deliveryOrderId: doRecord.id }, transaction: t });
                await doRecord.destroy({ transaction: t });
            }
        }

        await t.commit();
        res.json({ message: 'Sales Order cancelled successfully', order });
    } catch (error) {
        await t.rollback();
        res.status(500).json({ error: error.message });
    }
};

// Get sales items by customer with customer codes and stock availability
exports.getSalesItemsByCustomer = async (req, res) => {
    try {
        const { customerId, locationId = 1 } = req.body;
        console.log(customerId, locationId);

        // Validate required parameters
        if (!customerId) {
            return res.status(400).json({
                success: false,
                error: 'Customer ID is required'
            });
        }

        // Get customer information and check if customer exists
        const customer = await Customer.findByPk(customerId, {
            attributes: ['id', 'name', 'type', 'parentId']
        });

        if (!customer) {
            return res.status(404).json({
                success: false,
                error: 'Customer not found'
            });
        }

        // Build where clause for customer item codes with parent fallback
        const customerIds = [customerId];
        if (customer.parentId) {
            customerIds.unshift(customer.parentId); // Parent has priority
        }

        const whereClause = {
            customerId: { [Op.in]: customerIds },
            isActive: true
        };

        if (locationId) {
            whereClause.locationId = locationId;
        }

        // Get customer item codes with item details
        const customerItemCodes = await CustomerItemCode.findAll({
            where: whereClause,
            include: [
                {
                    model: Item,
                    as: 'Item',
                    where: {
                        status: 'active',
                        doNotAllowDirectSale: false,
                        isProductionRawMaterial: false
                    },
                    include: [
                        {
                            model: Category,
                            attributes: ['id', 'name']
                        }
                    ],
                    attributes: [
                        'id', 'name', 'sku', 'barcode', 'unit', 'sellingPrice',
                        'doNotAllowDirectSale', 'allowsMinus', 'isProductionRawMaterial',
                        'temperature', 'weight', 'itemsPerBox', 'isTaxInclusive',
                        'isFreeIssue', 'freeIssuePerCount', 'freeIssueCount'
                    ]
                },
                {
                    model: Location,
                    as: 'Location',
                    attributes: ['id', 'name']
                }
            ],
            order: [
                ['customerId', 'ASC'], // Parent customer codes first
                ['code', 'ASC']
            ]
        });


        console.log(customerItemCodes);


        if (customerItemCodes.length === 0) {
            return res.json({
                success: true,
                data: [],
                message: 'No items found for this customer'
            });
        }

        // Fetch category discounts for this customer and parent
        const categoryDiscounts = await CustomerCategoryDiscount.findAll({
            where: { customerId: { [Op.in]: [customerId, customer.parentId].filter(Boolean) } }
        });

        const discountMap = {}; // categoryId -> discountPercentage
        // Sort so specific customer discount overrides parent discount if both exist
        categoryDiscounts.sort((a, b) => {
            if (a.customerId === customerId) return 1;
            if (b.customerId === customerId) return -1;
            return 0;
        });
        categoryDiscounts.forEach(d => {
            discountMap[d.categoryId] = d.discountPercentage;
        });

        // Process each item to get stock information
        const itemsWithStock = [];
        const processedItemIds = new Set();

        for (const customerItemCode of customerItemCodes) {
            const item = customerItemCode.Item;

            // Skip if we already processed this item (parent customer code takes priority)
            if (processedItemIds.has(item.id)) {
                continue;
            }
            processedItemIds.add(item.id);

            // Get Active stock for this item (store stock only, exclude lorry stock)
            const stockWhereClause = {
                itemId: item.id,
                status: 'Active',
                storeId: { [Op.ne]: null }
            };

            if (locationId) {
                stockWhereClause.locationId = locationId;
            }

            const availableStock = await Stock.findAll({
                where: stockWhereClause,
                include: [
                    {
                        model: Item,
                        attributes: ['id', 'name', 'unit', 'sellingPrice']
                    }
                ],
                order: [
                    ['createdAt', 'ASC'] // FIFO: First in, first out
                ],
                attributes: [
                    'id', 'itemId', 'availableQty', 'weight', 'status',
                    'locationId', 'storeId', 'createdAt', 'updatedAt'
                ]
            });

            // Calculate total available quantity from all stock records
            const totalAvailableQuantity = availableStock.reduce(
                (sum, stock) => Number(sum) + Number(stock.availableQty || 0), 0
            );

            // Calculate total weight
            const totalWeight = availableStock.reduce(
                (sum, stock) => Number(sum) + Number(stock.weight || 0), 0
            );

            // Get the primary stock record (first available stock for FIFO)
            const primaryStock = availableStock.length > 0 ? availableStock[0] : null;

            // Get location information for stock records
            const locationIds = [...new Set(availableStock.map(stock => stock.locationId).filter(Boolean))];
            const locations = {};
            if (locationIds.length > 0) {
                const locationRecords = await Location.findAll({
                    where: { id: { [Op.in]: locationIds } },
                    attributes: ['id', 'name']
                });
                locationRecords.forEach(loc => {
                    locations[loc.id] = { id: loc.id, name: loc.name };
                });
            }

            // Prepare item data
            const itemData = {
                customerItemCode: {
                    id: customerItemCode.id,
                    code: customerItemCode.code,
                    customerId: customerItemCode.customerId,
                    isFromParent: customerItemCode.customerId !== customerId,
                    locationId: customerItemCode.locationId
                },
                item: {
                    id: item.id,
                    name: item.name,
                    sku: item.sku,
                    barcode: item.barcode,
                    unit: item.unit,
                    sellingPrice: item.sellingPrice,
                    temperature: item.temperature,
                    weight: item.weight,
                    itemsPerBox: item.itemsPerBox,
                    category: item.Category,
                    discountPercentage: (item.Category && discountMap[item.Category.id]) || 0,
                    isTaxInclusive: item.isTaxInclusive,
                    isFreeIssue: item.isFreeIssue || false,
                    freeIssuePerCount: item.freeIssuePerCount || 0,
                    freeIssueCount: item.freeIssueCount || 0,
                    flags: {
                        doNotAllowDirectSale: item.doNotAllowDirectSale,
                        allowsMinus: item.allowsMinus,
                        isProductionRawMaterial: item.isProductionRawMaterial
                    }
                },
                availability: {
                    totalAvailableQuantity,
                    totalWeight,
                    totalStockRecords: availableStock.length,
                    hasStock: totalAvailableQuantity > 0,
                    allowsNegativeStock: item.allowsMinus
                },
                primaryStock: primaryStock ? {
                    id: primaryStock.id,
                    availableQty: primaryStock.availableQty,
                    weight: primaryStock.weight,
                    status: primaryStock.status,
                    locationId: primaryStock.locationId,
                    storeId: primaryStock.storeId,
                    location: locations[primaryStock.locationId] || null,
                    createdAt: primaryStock.createdAt
                } : null,
                allStock: availableStock.map(stock => ({
                    id: stock.id,
                    availableQty: stock.availableQty,
                    weight: stock.weight,
                    status: stock.status,
                    locationId: stock.locationId,
                    storeId: stock.storeId,
                    location: locations[stock.locationId] || null,
                    createdAt: stock.createdAt,
                    updatedAt: stock.updatedAt
                })),
                warnings: {
                    noStock: totalAvailableQuantity === 0,
                    restrictedSale: item.doNotAllowDirectSale,
                    isRawMaterial: item.isProductionRawMaterial,
                    lowStock: totalAvailableQuantity > 0 && totalAvailableQuantity < 10 // Warning for low stock
                }
            };

            console.log(itemData);


            itemsWithStock.push(itemData);
        }

        // Sort final results by customer item code
        itemsWithStock.sort((a, b) => {
            if (a.customerItemCode.isFromParent !== b.customerItemCode.isFromParent) {
                return a.customerItemCode.isFromParent ? 1 : -1; // Own items first
            }
            return a.customerItemCode.code.localeCompare(b.customerItemCode.code);
        });

        // Prepare response summary
        const summary = {
            totalItems: itemsWithStock.length,
            itemsWithStock: itemsWithStock.filter(item => item.availability.hasStock).length,
            itemsWithoutStock: itemsWithStock.filter(item => !item.availability.hasStock).length,
            lowStockItems: itemsWithStock.filter(item => item.warnings.lowStock).length,
            restrictedItems: itemsWithStock.filter(item => item.warnings.restrictedSale).length,
            parentItemCodes: itemsWithStock.filter(item => item.customerItemCode.isFromParent).length,
            totalAvailableQuantity: itemsWithStock.reduce((sum, item) => sum + item.availability.totalAvailableQuantity, 0),
            totalWeight: itemsWithStock.reduce((sum, item) => sum + item.availability.totalWeight, 0)
        };

        res.json({
            success: true,
            data: itemsWithStock,
            summary,
            customer: {
                id: customer.id,
                name: customer.name,
                type: customer.type,
                hasParent: !!customer.parentId
            },
            filters: {
                customerId,
                locationId
            }
        });

    } catch (error) {
        console.error('Error fetching sales items by customer:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error while fetching sales items',
            message: error.message
        });
    }
};

// Get sales items for mobile with active items, per-rep filtering, and stock details
exports.getSalesItemsByCustomerMobile = async (req, res) => {
    try {
        const { customerId, salespersonId, locationId = 1 } = req.body;
        const effectiveSalespersonId = (salespersonId && Number(salespersonId) > 0)
            ? Number(salespersonId)
            : (req.user && req.user.id ? Number(req.user.id) : null);
        console.log("Mobile items request:", customerId, effectiveSalespersonId, locationId);

        // Validate required parameters
        if (!customerId) {
            return res.status(400).json({
                success: false,
                error: 'Customer ID is required'
            });
        }

        // Get customer information
        const customer = await Customer.findByPk(customerId, {
            attributes: ['id', 'name', 'type', 'parentId']
        });

        if (!customer) {
            return res.status(404).json({
                success: false,
                error: 'Customer not found'
            });
        }

        const itemWhere = {
            status: 'active',
            doNotAllowDirectSale: false,
            isProductionRawMaterial: false
        };

        // Apply per-sales-rep product permissions if configured for this rep
        if (effectiveSalespersonId) {
            const repItemRules = await SalesPersonItem.findAll({
                where: { userId: effectiveSalespersonId },
                attributes: ['itemId', 'isAllowed']
            });

            if (repItemRules.length > 0) {
                const allowedItemIds = repItemRules
                    .filter(r => r.isAllowed)
                    .map(r => r.itemId);

                if (allowedItemIds.length === 0) {
                    return res.json({
                        success: true,
                        data: []
                    });
                }

                itemWhere.id = { [Op.in]: allowedItemIds };
            }
        }

        // Fetch allowed active items
        const items = await Item.findAll({
            where: itemWhere,
            include: [
                {
                    model: Category,
                    attributes: ['id', 'name']
                }
            ],
            attributes: ['id', 'name', 'sku', 'unit', 'sellingPrice', 'weight', 'isFreeIssue', 'freeIssuePerCount', 'freeIssueCount'],
            order: [['name', 'ASC']]
        });

        if (items.length === 0) {
            return res.json({
                success: true,
                data: []
            });
        }

        // Batch fetch Active store stock for all returned items
        const itemIds = items.map(i => i.id);
        const stockWhereClause = {
            itemId: { [Op.in]: itemIds },
            status: 'Active',
            storeId: { [Op.ne]: null }
        };

        if (locationId) {
            stockWhereClause.locationId = locationId;
        }

        const stocks = await Stock.findAll({
            where: stockWhereClause,
            attributes: ['itemId', 'availableQty']
        });

        const stockByItem = new Map();
        for (const stock of stocks) {
            const id = Number(stock.itemId);
            stockByItem.set(id, (stockByItem.get(id) || 0) + Number(stock.availableQty || 0));
        }

        const itemsWithStock = items.map(item => ({
            itemId: item.id,
            name: item.name,
            sku: item.sku,
            categoryName: item.Category ? item.Category.name : null,
            unit: item.unit,
            sellingPrice: item.sellingPrice,
            weight: item.weight,
            availableQty: Math.max(0, stockByItem.get(Number(item.id)) || 0),
            isFreeIssue: item.isFreeIssue,
            freeIssuePerCount: item.freeIssuePerCount,
            freeIssueCount: item.freeIssueCount
        }));

        res.json({
            success: true,
            data: itemsWithStock
        });
    } catch (error) {
        console.error('Error fetching mobile sales items:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error while fetching mobile sales items',
            message: error.message
        });
    }
};