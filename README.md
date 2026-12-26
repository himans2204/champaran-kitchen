# Champaran Kitchen

**Ghar jaisa khana.**

A restaurant website and owner dashboard prototype for Champaran Kitchen, a local food business.

## About the Project

Champaran Kitchen is a responsive restaurant website designed to showcase the menu and provide an interface for the shop owner to manage food items, prices, availability, and service timings.

The project focuses on a simple, welcoming design inspired by traditional Indian food businesses.

## Features

### Customer Website
- Responsive restaurant homepage.
- Four thali categories: Veg, Egg, Chicken, and Mutton.
- Menu availability based on lunch and dinner schedules.
- Automatic service detection using Indian Standard Time (IST).
- Clear ordering-availability indicators.

### Owner Dashboard
- Edit thali names, descriptions, and prices.
- Manage food contents.
- Separate lunch and dinner contents for Veg Thali.
- Shared contents for Egg, Chicken, and Mutton Thalis.
- Independently manage lunch and dinner availability.
- Configure daily lunch and dinner timings.
- Temporarily close the service.

## Technology Stack

- HTML5
- CSS3
- JavaScript
- Browser Local Storage

## Run Locally

Clone the repository:

```bash
git clone https://github.com/himans2204/champaran-kitchen.git
```

Open the project folder:

```bash
cd champaran-kitchen
```

Start a local server:

```bash
python3 -m http.server 4173
```

Open in your browser:

```text
http://127.0.0.1:4173/
```

Owner dashboard:

```text
http://127.0.0.1:4173/owner.html
```

## Current Project Status

This is an early frontend prototype.

- Owner dashboard data is stored in browser Local Storage.
- Changes are not synchronized across different devices.
- Authentication and backend database are not implemented.
- Online ordering and payment processing are not connected.

This prototype is intended for frontend development and testing, not production use.

## Future Improvements

- Backend and database integration.
- Secure owner authentication.
- Functional customer ordering and cart.
- Order management for the owner.
- Payment status management.
- Deployment and live website hosting.

## Author

Himanshu Singh

GitHub: https://github.com/himans2204
