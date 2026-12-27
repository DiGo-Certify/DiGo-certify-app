import { isDigest } from '@/services/ethereum/scripts/claims/certificateSet';

// Validation utilities
export const VALIDATION_MESSAGES = {
    REQUIRED_FIELD: 'This field is required',
    INVALID_EMAIL: 'Please enter a valid email address',
    INVALID_WALLET: 'Please enter a valid wallet address (0x...)',
    INVALID_NUMBER: 'Please enter a valid number',
    INVALID_URL: 'Please enter a valid URL',
    PASSWORD_TOO_SHORT: 'Password must be at least 8 characters',
    FILE_TOO_LARGE: 'File size must be less than 10MB',
    INVALID_FILE_TYPE: 'Invalid file type',
};

export const isValidEmail = email => {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
};

export const isValidWalletAddress = address => {
    if (!address) return false;
    return /^0x[a-fA-F0-9]{40}$/.test(address);
};

export const isValidUrl = url => {
    try {
        new URL(url);
        return true;
    } catch {
        return false;
    }
};

export const isValidNumber = value => {
    return !isNaN(value) && !isNaN(parseFloat(value));
};

export const validateRequired = (value, fieldName) => {
    if (!value || value.toString().trim() === '') {
        return `${fieldName} is required`;
    }
    return null;
};

export const validateEmail = email => {
    if (!email) return VALIDATION_MESSAGES.REQUIRED_FIELD;
    if (!isValidEmail(email)) return VALIDATION_MESSAGES.INVALID_EMAIL;
    return null;
};

export const validateWalletAddress = address => {
    if (!address) return VALIDATION_MESSAGES.REQUIRED_FIELD;
    if (!isValidWalletAddress(address)) return VALIDATION_MESSAGES.INVALID_WALLET;
    return null;
};

export const validateNumber = (value, fieldName) => {
    if (!value) return `${fieldName} is required`;
    if (!isValidNumber(value)) return `${fieldName} must be a valid number`;
    return null;
};

export const validateUrl = url => {
    if (!url) return null; // URL is optional in most cases
    if (!isValidUrl(url)) return VALIDATION_MESSAGES.INVALID_URL;
    return null;
};

export const validatePassword = password => {
    if (!password) return VALIDATION_MESSAGES.REQUIRED_FIELD;
    if (password.length < 8) return VALIDATION_MESSAGES.PASSWORD_TOO_SHORT;
    return null;
};

export function validateCertificateForm({ mode, studentAddress, certificate, replaces }) {
    const errors = {};

    const walletError = validateWalletAddress(studentAddress);
    if (walletError) errors.studentAddress = walletError;

    if (!certificate.value.trim()) {
        errors.certificate = 'Please provide either a certificate URL or upload a file';
    } else if (certificate.kind === 'link') {
        const urlError = validateUrl(certificate.value);
        if (urlError) errors.certificate = urlError;
    }

    if (mode === 'correct') {
        const previousCertificate = replaces.trim();
        if (!isDigest(previousCertificate) && !isValidUrl(previousCertificate)) {
            errors.replaces = 'Enter the previous certificate link or its unsalted digest';
        }
    }

    return {
        isValid: Object.keys(errors).length === 0,
        errors,
    };
}

export const validateRequestForm = form => {
    const errors = {};

    // Required fields for certificate request
    const requiredFields = ['name', 'studentNumber', 'institutionCode', 'OID'];
    requiredFields.forEach(field => {
        const error = validateRequired(form[field], field);
        if (error) errors[field] = error;
    });

    // Specific validations
    if (form.studentNumber) {
        const studentNumberError = validateNumber(form.studentNumber, 'Student Number');
        if (studentNumberError) errors.studentNumber = studentNumberError;
    }

    if (form.institutionCode) {
        const instCodeError = validateNumber(form.institutionCode, 'Institution Code');
        if (instCodeError) errors.institutionCode = instCodeError;
    }

    return {
        isValid: Object.keys(errors).length === 0,
        errors,
    };
};

export const validateValidationForm = form => {
    const errors = {};

    const walletError = validateWalletAddress(form.userAddress);
    if (walletError) {
        errors.userAddress = walletError;
    }

    if (!form.certificateProvided && !form.certificateLink) {
        errors.certificateLink = 'Please upload a certificate or insert a URL';
    } else if (form.certificateLink) {
        const urlError = validateUrl(form.certificateLink);
        if (urlError) errors.certificateLink = urlError;
    }

    return {
        isValid: Object.keys(errors).length === 0,
        errors,
    };
};
