# Shop prices

The shop shares one PriceList across requests. Each feed is a complete price list
and can fail between rows.

Until a whole feed succeeds, every lookup must return immediately from the last
complete list, even after a failed refresh.
